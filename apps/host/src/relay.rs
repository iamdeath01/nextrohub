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
use std::process::{Child, Command, Stdio};
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};
use url::Url;
use windows_sys::Win32::Foundation::HWND;

const RELAY_PACKET_MAGIC: [u8; 4] = *b"P2RM";
const MAX_MP4_BOX_BYTES: usize = 16 * 1024 * 1024;
const MAX_RELAY_UNIT_BYTES: usize = 240 * 1024;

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
                        bail!("MP4 media fragment exceeds relay limit");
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
    let mut started = false;
    loop {
        tokio::select! {
            read = encoder.output.read(&mut buffer) => {
                let size = read.context("Game relay capture read failed")?;
                if size == 0 { bail!("Game relay capture ended"); }
                for unit in packetizer.push(&buffer[..size])? {
                    let is_media = unit.kind == 1;
                    tokio::time::timeout(std::time::Duration::from_secs(1), sender.send(Message::Binary(wire_unit(unit).into()))).await
                        .context("Relay upload cannot keep up with the stream")?.context("Game relay video connection closed")?;
                    if is_media && !started {
                        started = true;
                        let _ = outgoing.send(Envelope::status(&session_id, "player_connected"));
                        eprintln!("HTTPS relay {session_id}: keyframe-aligned video started");
                    }
                }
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
    use super::{FragmentedMp4Packetizer, Mp4Unit};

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
    fn unit_shape_remains_explicit_for_relay_framing() {
        let unit = Mp4Unit {
            kind: 1,
            bytes: vec![0, 0, 0, 8, b'm', b'o', b'o', b'f'],
        };
        assert_eq!(super::wire_unit(unit)[..6], [b'P', b'2', b'R', b'M', 1, 1]);
    }
}
