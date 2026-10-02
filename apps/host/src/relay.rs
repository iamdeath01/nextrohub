//! Browser video and input over authenticated HTTPS WebSockets. This path is
//! usable when a phone cannot establish a direct WebRTC/UDP connection.
use crate::audio::AudioCapture;
use crate::config::Config;
use crate::game::window_belongs_to;
use crate::input::{InputEvent, InputQueueResult, InputWorker};
use crate::media::{
    build_gfxcapture_filter, current_client_size, ffmpeg_executable, StreamProfile,
};
use crate::rtc::Envelope;
use anyhow::{bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::os::windows::io::{FromRawHandle, IntoRawHandle};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};
use url::Url;
use windows_sys::Win32::Foundation::HWND;

const RELAY_PACKET_MAGIC: [u8; 4] = *b"P2RM";
const MAX_MP4_BOX_BYTES: usize = 16 * 1024 * 1024;
const MAX_RELAY_UNIT_BYTES: usize = 240 * 1024;
const RELAY_UPLOAD_GRACE: std::time::Duration = std::time::Duration::from_secs(5);
// gfxcapture provides variable-rate frames: a 12-frame GOP can last much
// longer than 200 ms in a menu or a game rendering below 60 fps. Cut only on
// video IDRs, but request those by media time as well as by frame count.
const RELAY_KEYFRAME_EXPRESSION: &str = "expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+0.2))";

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Mp4Unit {
    pub kind: u8, // 0 = init segment, 1 = complete keyframe-led media fragment
    pub bytes: Vec<u8>,
}

#[derive(Default)]
pub(crate) struct FragmentedMp4Packetizer {
    pending: Vec<u8>,
    init: Vec<u8>,
    prefix: Vec<u8>,
    fragment: Vec<u8>,
    init_sent: bool,
}

impl FragmentedMp4Packetizer {
    pub(crate) fn push(&mut self, input: &[u8]) -> Result<Vec<Mp4Unit>> {
        self.pending.extend_from_slice(input);
        let mut units = Vec::new();
        loop {
            if self.pending.len() < 8 {
                break;
            }
            let size32 = u32::from_be_bytes(self.pending[0..4].try_into()?);
            let kind: [u8; 4] = self.pending[4..8].try_into()?;
            let (size, header) = if size32 == 1 {
                if self.pending.len() < 16 {
                    break;
                }
                let wide = u64::from_be_bytes(self.pending[8..16].try_into()?);
                (usize::try_from(wide).context("MP4 box size overflow")?, 16)
            } else if size32 == 0 {
                bail!("Live MP4 stream used an unbounded box");
            } else {
                (size32 as usize, 8)
            };
            if size < header || size > MAX_MP4_BOX_BYTES {
                bail!("Invalid MP4 box size {size}");
            }
            if self.pending.len() < size {
                break;
            }
            let box_bytes: Vec<u8> = self.pending.drain(..size).collect();

            if !self.init_sent {
                if kind == *b"moof" {
                    if self.init.is_empty() {
                        bail!("MP4 media started before its initialization segment");
                    }
                    units.push(Mp4Unit {
                        kind: 0,
                        bytes: std::mem::take(&mut self.init),
                    });
                    self.init_sent = true;
                    self.fragment.extend_from_slice(&self.prefix);
                    self.prefix.clear();
                    self.fragment.extend_from_slice(&box_bytes);
                } else {
                    self.init.extend_from_slice(&box_bytes);
                    if self.init.len() > MAX_RELAY_UNIT_BYTES {
                        bail!("MP4 initialization segment exceeds relay limit");
                    }
                }
            } else if kind == *b"moof" {
                if !self.fragment.is_empty() {
                    bail!("MP4 media fragment ended before mdat");
                }
                self.fragment.extend_from_slice(&self.prefix);
                self.prefix.clear();
                self.fragment.extend_from_slice(&box_bytes);
            } else if !self.fragment.is_empty() {
                self.fragment.extend_from_slice(&box_bytes);
                if kind == *b"mdat" {
                    if self.fragment.len() > MAX_RELAY_UNIT_BYTES {
                        bail!(
                            "MP4 media fragment exceeds relay limit: {} bytes (limit {})",
                            self.fragment.len(),
                            MAX_RELAY_UNIT_BYTES
                        );
                    }
                    units.push(Mp4Unit {
                        kind: 1,
                        bytes: std::mem::take(&mut self.fragment),
                    });
                }
            } else {
                self.prefix.extend_from_slice(&box_bytes);
                if self.prefix.len() > MAX_MP4_BOX_BYTES {
                    bail!("MP4 fragment prefix exceeds limit");
                }
            }
        }
        Ok(units)
    }
}

pub(crate) fn wire_unit(unit: Mp4Unit) -> Vec<u8> {
    let mut packet = Vec::with_capacity(6 + unit.bytes.len());
    packet.extend_from_slice(&RELAY_PACKET_MAGIC);
    packet.extend_from_slice(&[1, unit.kind]);
    packet.extend_from_slice(&unit.bytes);
    packet
}

#[derive(Default)]
struct PendingRelayUnits {
    init: Option<Mp4Unit>,
    media: Option<Mp4Unit>,
    skipped: u64,
}

impl PendingRelayUnits {
    fn push(&mut self, unit: Mp4Unit) -> u64 {
        if unit.kind == 0 {
            self.init = Some(unit);
        } else {
            // Every muxed media unit starts at a video keyframe. Preserve the
            // complete unit and its timestamps; replace only unsent fragments.
            if self.media.replace(unit).is_some() {
                self.skipped += 1;
            }
        }
        self.skipped
    }

    fn pop(&mut self) -> Option<Mp4Unit> {
        self.init.take().or_else(|| self.media.take())
    }
}

#[derive(Default)]
struct RelayUploadQueue {
    pending: Mutex<PendingRelayUnits>,
    ready: Notify,
}

impl RelayUploadQueue {
    fn push(&self, unit: Mp4Unit) -> u64 {
        let skipped = self.pending.lock().unwrap().push(unit);
        self.ready.notify_one();
        skipped
    }

    async fn next(&self) -> Mp4Unit {
        loop {
            if let Some(unit) = self.pending.lock().unwrap().pop() {
                return unit;
            }
            self.ready.notified().await;
        }
    }
}

/// Owns both the game-only PCM capture and muxer. Kill first to unblock a
/// stalled stdin write before joining the capture thread on teardown.
pub(crate) struct RelayEncoder {
    child: Child,
    audio: Option<AudioCapture>,
    pub output: tokio::fs::File,
}

impl RelayEncoder {
    pub(crate) fn start(
        session_id: &str,
        pid: u32,
        hwnd_id: usize,
        profile: StreamProfile,
    ) -> Result<Self> {
        if !window_belongs_to(pid, hwnd_id as HWND) {
            bail!("Game window changed before relay capture");
        }
        let (max_width, max_height, bitrate_mbps, gop) = profile.relay_limits();
        let capture_filter = build_gfxcapture_filter(
            hwnd_id,
            current_client_size(hwnd_id as HWND)?,
            max_width,
            max_height,
        )?;
        let filter = format!("hwdownload,format=bgra,scale=w='min({max_width},iw)':h='min({max_height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,format=yuv420p");
        let bitrate = format!("{bitrate_mbps}M");
        let vbv = format!("{}k", bitrate_mbps * 100);
        let mut child = Command::new(ffmpeg_executable())
            .creation_flags(0x08000000) // CREATE_NO_WINDOW: no encoder console over the game.
            .args([
                "-hide_banner",
                "-loglevel",
                "warning",
                "-nostdin",
                "-thread_queue_size",
                "8",
                "-f",
                "lavfi",
                "-i",
                &capture_filter,
                "-thread_queue_size",
                "8",
                "-f",
                "f32le",
                "-ar",
                "48000",
                "-ac",
                "2",
                "-probesize",
                "32",
                "-analyzeduration",
                "0",
                "-i",
                "pipe:0",
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-vf",
                &filter,
                // Preserve capture timestamps. CFR duplication can enqueue old
                // frames after a game stalls; it also hides its real frame rate.
                "-fps_mode:v",
                "passthrough",
                "-c:v",
                "h264_nvenc",
                "-preset",
                "p1",
                "-tune",
                "ull",
                "-profile:v",
                "baseline",
                "-level:v",
                "3.2",
                "-rc",
                "cbr",
                "-b:v",
                &bitrate,
                "-maxrate",
                &bitrate,
                "-bufsize",
                &vbv,
                "-g",
                &gop.to_string(),
                "-force_key_frames:v",
                RELAY_KEYFRAME_EXPRESSION,
                "-bf",
                "0",
                "-rc-lookahead",
                "0",
                "-zerolatency",
                "1",
                "-forced-idr",
                "1",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-ar",
                "48000",
                "-ac",
                "2",
                "-movflags",
                "frag_keyframe+empty_moov+default_base_moof",
                "-flush_packets",
                "1",
                "-f",
                "mp4",
                "pipe:1",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .context("Could not start game relay video/audio capture")?;
        let output = child.stdout.take().context("Relay capture has no output")?;
        // std pipes are blocking handles; tokio::fs performs their reads on the
        // blocking pool instead of blocking the signalling/input runtime.
        let output = tokio::fs::File::from_std(unsafe {
            std::fs::File::from_raw_handle(output.into_raw_handle())
        });
        let mut encoder = Self {
            child,
            audio: None,
            output,
        };
        if let Some(stderr) = encoder.child.stderr.take() {
            let log_id = session_id.to_owned();
            std::thread::spawn(move || {
                use std::io::{BufRead, BufReader};
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    eprintln!("Session {log_id} FFmpeg relay: {line}");
                }
            });
        }
        let stdin = encoder
            .child
            .stdin
            .take()
            .context("Relay audio input unavailable")?;
        encoder.audio = Some(AudioCapture::start(pid, stdin)?);
        Ok(encoder)
    }
}

impl Drop for RelayEncoder {
    fn drop(&mut self) {
        let _ = self.child.kill();
        if let Some(audio) = &mut self.audio {
            audio.stop();
        }
        let _ = self.child.wait();
    }
}

pub async fn stream(
    config: Config,
    session_id: String,
    pid: u32,
    hwnd_id: usize,
    profile: StreamProfile,
    outgoing: mpsc::UnboundedSender<Envelope>,
    stop: mpsc::UnboundedSender<String>,
) -> Result<()> {
    if !window_belongs_to(pid, hwnd_id as HWND) {
        bail!("Game window changed before relay capture");
    }
    let mut url = Url::parse(&format!(
        "{}/ws/relay/host",
        config.api_url.trim_end_matches('/')
    ))?;
    url.set_scheme(if url.scheme() == "https" { "wss" } else { "ws" })
        .map_err(|_| anyhow::anyhow!("Invalid relay URL"))?;
    url.query_pairs_mut().append_pair("sessionId", &session_id);
    let mut request = url.as_str().into_client_request()?;
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {}", config.agent_token).parse()?,
    );
    let (socket, _) = tokio_tungstenite::connect_async(request)
        .await
        .context("Relay connection failed")?;
    let (mut sender, mut receiver) = socket.split();
    let input = InputWorker::start(pid, hwnd_id as HWND);
    let input_queue = input.queue();
    let encoder_id = session_id.clone();
    let mut encoder = tokio::task::spawn_blocking(move || {
        RelayEncoder::start(&encoder_id, pid, hwnd_id, profile)
    })
    .await??;
    let mut buffer = [0u8; 16 * 1024];
    let mut packetizer = FragmentedMp4Packetizer::default();
    let upload = Arc::new(RelayUploadQueue::default());
    let writer_queue = upload.clone();
    let writer_id = session_id.clone();
    let writer_outgoing = outgoing.clone();
    // A JoinSet aborts the writer when the owning stream is cancelled. The
    // encoder is still owned below and kills its process on every exit path.
    let mut writer = tokio::task::JoinSet::<Result<()>>::new();
    writer.spawn(async move {
        let mut started = false;
        loop {
            let unit = writer_queue.next().await;
            let is_media = unit.kind == 1;
            tokio::time::timeout(
                RELAY_UPLOAD_GRACE,
                sender.send(Message::Binary(wire_unit(unit).into())),
            )
            .await
            .context("Relay upload stalled for five seconds")?
            .context("Game relay video connection closed")?;
            if is_media && !started {
                started = true;
                let _ = writer_outgoing.send(Envelope::status(&writer_id, "player_connected"));
                eprintln!("HTTPS relay {writer_id}: keyframe-aligned video started");
            }
        }
    });
    let mut logged_skips = 0;
    let mut media_units = 0u64;
    let mut largest_unit_bytes = 0usize;
    let mut last_unit_report = std::time::Instant::now();
    loop {
        tokio::select! {
            read = encoder.output.read(&mut buffer) => {
                let size = read.context("Game relay capture read failed")?;
                if size == 0 { bail!("Game relay capture ended"); }
                for unit in packetizer.push(&buffer[..size])? {
                    if unit.kind == 1 {
                        media_units += 1;
                        largest_unit_bytes = largest_unit_bytes.max(unit.bytes.len());
                        if media_units == 1 || last_unit_report.elapsed().as_secs() >= 30 {
                            eprintln!("HTTPS relay {session_id}: {media_units} complete fragments; largest={largest_unit_bytes} bytes; limit={MAX_RELAY_UNIT_BYTES}");
                            last_unit_report = std::time::Instant::now();
                        }
                    }
                    let skipped = upload.push(unit);
                    if skipped > logged_skips && (logged_skips == 0 || skipped >= logged_skips + 25) {
                        eprintln!("HTTPS relay {session_id}: skipped {skipped} unsent complete fragments to retain live video");
                        logged_skips = skipped;
                    }
                }
            }
            result = writer.join_next() => {
                result.context("Relay upload task disappeared")?
                    .context("Relay upload task panicked")??;
                bail!("Relay upload task ended");
            }
            message = receiver.next() => {
                let Some(Ok(message)) = message else { bail!("Game relay input connection closed"); };
                if let Message::Text(text) = message {
                    if text.len() > 2048 { continue; }
                    let Ok(value) = serde_json::from_str::<Value>(&text) else { continue; };
                    if value.get("type").and_then(Value::as_str) != Some("input") { continue; }
                    if let Ok(event) = serde_json::from_value::<InputEvent>(value["payload"].clone()) {
                        match event {
                            InputEvent::Stop => { let _ = stop.send("completed".into()); break; }
                            other => {
                                if input_queue.enqueue(other) == InputQueueResult::DroppedTransition {
                                    let _ = outgoing.send(Envelope::new("input_warning", &session_id,
                                        serde_json::json!({"reason": "host_input_queue_full"})));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        FragmentedMp4Packetizer, Mp4Unit, PendingRelayUnits, RelayUploadQueue, MAX_RELAY_UNIT_BYTES,
    };

    fn box_bytes(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut result = Vec::with_capacity(8 + body.len());
        result.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
        result.extend_from_slice(kind);
        result.extend_from_slice(body);
        result
    }

    #[test]
    fn packetizer_emits_complete_init_and_media_units_from_split_reads() {
        let mut stream = box_bytes(b"ftyp", &[0, 0, 0, 0]);
        stream.extend(box_bytes(b"moov", &[1, 2]));
        stream.extend(box_bytes(b"moof", &[3]));
        stream.extend(box_bytes(b"mdat", &[4, 5, 6]));
        stream.extend(box_bytes(b"moof", &[7]));
        stream.extend(box_bytes(b"mdat", &[8, 9]));
        let mut packetizer = FragmentedMp4Packetizer::default();
        let mut units = Vec::new();
        for chunk in stream.chunks(3) {
            units.extend(packetizer.push(chunk).unwrap());
        }
        assert_eq!(units.len(), 3);
        assert_eq!(units[0].kind, 0);
        assert_eq!(units[1].kind, 1);
        assert_eq!(units[2].kind, 1);
        assert!(units[0].bytes.windows(4).any(|part| part == b"ftyp"));
        assert!(units[0].bytes.windows(4).any(|part| part == b"moov"));
        assert_eq!(
            units[1]
                .bytes
                .windows(4)
                .filter(|part| *part == b"moof")
                .count(),
            1
        );
    }

    #[test]
    fn packetizer_rejects_unbounded_and_overlarge_boxes() {
        let mut packetizer = FragmentedMp4Packetizer::default();
        assert!(packetizer
            .push(&[0, 0, 0, 0, b'f', b't', b'y', b'p'])
            .is_err());
        let large = ((16 * 1024 * 1024 + 1) as u32).to_be_bytes();
        let mut input = large.to_vec();
        input.extend_from_slice(b"free");
        assert!(packetizer.push(&input).is_err());
    }

    #[test]
    fn oversized_complete_fragment_is_rejected_without_emitting_partial_media() {
        let mut packetizer = FragmentedMp4Packetizer::default();
        let mut init = box_bytes(b"ftyp", &[0; 4]);
        init.extend(box_bytes(b"moov", &[1, 2]));
        init.extend(box_bytes(b"moof", &[3]));
        let units = packetizer.push(&init).unwrap();
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].kind, 0);
        let body = vec![0; MAX_RELAY_UNIT_BYTES];
        let oversized = box_bytes(b"mdat", &body);
        // A split read may contain part of a box, but must never turn that
        // partial encoded data into a recoverable/keyframe media unit.
        assert!(packetizer.push(&oversized[..100]).unwrap().is_empty());
        let error = packetizer.push(&oversized[100..]).unwrap_err();
        assert!(error.to_string().contains("245777 bytes (limit 245760)"));
    }

    #[test]
    fn unit_shape_remains_explicit_for_relay_framing() {
        let unit = Mp4Unit {
            kind: 1,
            bytes: vec![0, 0, 0, 8, b'm', b'o', b'o', b'f'],
        };
        assert_eq!(super::wire_unit(unit)[..6], [b'P', b'2', b'R', b'M', 1, 1]);
    }

    #[test]
    fn stalled_upload_retains_init_and_newest_complete_fragment_with_bounded_bytes() {
        let mut pending = PendingRelayUnits::default();
        pending.push(Mp4Unit {
            kind: 0,
            bytes: vec![0; MAX_RELAY_UNIT_BYTES],
        });
        for index in 1..=100 {
            pending.push(Mp4Unit {
                kind: 1,
                bytes: vec![index; MAX_RELAY_UNIT_BYTES],
            });
        }
        let queued_bytes = pending.init.as_ref().unwrap().bytes.len()
            + pending.media.as_ref().unwrap().bytes.len();
        assert_eq!(queued_bytes, 2 * MAX_RELAY_UNIT_BYTES);
        assert_eq!(pending.skipped, 99);
        assert_eq!(pending.pop().unwrap().kind, 0);
        assert_eq!(
            pending.pop().unwrap().bytes,
            vec![100; MAX_RELAY_UNIT_BYTES]
        );
        assert!(pending.pop().is_none());
    }

    #[tokio::test]
    async fn relay_upload_wakes_after_empty_queue_and_resumes_at_newest_fragment() {
        let queue = std::sync::Arc::new(RelayUploadQueue::default());
        let consumer_queue = queue.clone();
        let consumer = tokio::spawn(async move { consumer_queue.next().await });
        tokio::task::yield_now().await;
        queue.push(Mp4Unit {
            kind: 0,
            bytes: vec![1],
        });
        let init = tokio::time::timeout(std::time::Duration::from_secs(1), consumer)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(init.kind, 0);
        // While the writer is busy transmitting its current unit, the reader
        // continues draining the encoder rather than creating seconds of lag.
        queue.push(Mp4Unit {
            kind: 1,
            bytes: vec![2, 2, 2],
        });
        queue.push(Mp4Unit {
            kind: 1,
            bytes: vec![3, 3, 3],
        });
        assert_eq!(queue.next().await.bytes, vec![3, 3, 3]);
        assert_eq!(queue.pending.lock().unwrap().skipped, 1);
    }
}
