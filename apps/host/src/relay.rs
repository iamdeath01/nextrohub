//! Browser video and input over authenticated HTTPS WebSockets. This path is
//! usable when a phone cannot establish a direct WebRTC/UDP connection.
use crate::audio::AudioCapture;
use crate::config::Config;
use crate::game::window_belongs_to;
use crate::input::{InputEvent, InputQueueResult, InputWorker};
use crate::media::{
    build_gfxcapture_filter, current_client_size, ffmpeg_executable, fit_capture_canvas,
    gpu_window_capture_args, one_frame_vbv_buffer_kbits, StreamProfile,
};
use crate::rtc::Envelope;
use crate::window_target::GameWindowTarget;
use anyhow::{bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::os::windows::io::{FromRawHandle, IntoRawHandle};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc as std_mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};
use url::Url;
use windows_sys::Win32::Foundation::HWND;

const RELAY_PACKET_MAGIC: [u8; 4] = *b"P2RM";
const MAX_MP4_BOX_BYTES: usize = 16 * 1024 * 1024;
// Keep the complete host WebSocket message within the API's existing 256 KiB
// maxPayload, including the six-byte P2RM envelope.
const RELAY_PACKET_HEADER_BYTES: usize = 6;
const MAX_RELAY_WS_MESSAGE_BYTES: usize = 256 * 1024;
const MAX_RELAY_UNIT_BYTES: usize = MAX_RELAY_WS_MESSAGE_BYTES - RELAY_PACKET_HEADER_BYTES;
const RELAY_UPLOAD_GRACE: std::time::Duration = std::time::Duration::from_secs(5);
const GEOMETRY_POLL_INTERVAL: Duration = Duration::from_millis(500);
const GEOMETRY_STABLE_DEBOUNCE: Duration = Duration::from_secs(1);
const GEOMETRY_RESTART_COOLDOWN: Duration = Duration::from_secs(2);
// gfxcapture provides variable-rate frames. Cut only on video IDRs, with a
// media-time request plus a short GOP as a frame-count upper bound.
const RELAY_KEYFRAME_INTERVAL_MILLIS: u64 = 125;

fn relay_keyframe_expression() -> String {
    let interval_seconds = RELAY_KEYFRAME_INTERVAL_MILLIS as f64 / 1000.0;
    format!("expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+{interval_seconds:.3}))")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CaptureGeometry {
    hwnd_id: usize,
    client_size: (i32, i32),
    canvas_size: (u32, u32),
}

#[derive(Clone, Copy, Debug)]
struct PendingGeometry {
    geometry: CaptureGeometry,
    since: Instant,
}

struct GeometryChangeDetector {
    current: CaptureGeometry,
    pending: Option<PendingGeometry>,
    last_restart: Instant,
}

impl GeometryChangeDetector {
    fn new(initial: CaptureGeometry, now: Instant) -> Self {
        Self {
            current: initial,
            pending: None,
            last_restart: now,
        }
    }

    fn current(&self) -> CaptureGeometry {
        self.current
    }

    fn observe(&mut self, observed: CaptureGeometry, now: Instant) -> Option<CaptureGeometry> {
        if same_capture_surface(observed, self.current) {
            self.current = observed;
            self.pending = None;
            return None;
        }

        let pending = match self.pending.as_mut() {
            Some(pending) if same_capture_surface(pending.geometry, observed) => {
                pending.geometry = observed;
                pending
            }
            _ => {
                self.pending = Some(PendingGeometry {
                    geometry: observed,
                    since: now,
                });
                return None;
            }
        };
        if now.duration_since(pending.since) >= GEOMETRY_STABLE_DEBOUNCE
            && now.duration_since(self.last_restart) >= GEOMETRY_RESTART_COOLDOWN
        {
            let stable = pending.geometry;
            self.pending = None;
            Some(stable)
        } else {
            None
        }
    }

    fn restarted(&mut self, actual: CaptureGeometry, now: Instant) {
        self.current = actual;
        self.pending = None;
        self.last_restart = now;
    }

    fn invalid_sample(&mut self) {
        self.pending = None;
    }
}

fn same_capture_surface(left: CaptureGeometry, right: CaptureGeometry) -> bool {
    left.hwnd_id == right.hwnd_id && left.canvas_size == right.canvas_size
}

fn geometry_for_client_size(
    client_size: (i32, i32),
    profile: StreamProfile,
) -> Result<CaptureGeometry> {
    let (max_width, max_height, _, _, _) = profile.relay_limits();
    Ok(CaptureGeometry {
        hwnd_id: 0,
        client_size,
        canvas_size: fit_capture_canvas(client_size.0, client_size.1, max_width, max_height)?,
    })
}

fn read_capture_geometry(
    pid: u32,
    hwnd_id: usize,
    profile: StreamProfile,
) -> Result<CaptureGeometry> {
    let hwnd = hwnd_id as HWND;
    if !window_belongs_to(pid, hwnd) {
        bail!("Game window changed before relay capture");
    }
    let mut geometry = geometry_for_client_size(current_client_size(hwnd)?, profile)?;
    geometry.hwnd_id = hwnd_id;
    Ok(geometry)
}

fn poll_capture_geometry(
    target: &GameWindowTarget,
    profile: StreamProfile,
) -> Result<Option<CaptureGeometry>> {
    let Some(hwnd) = target.refresh()? else {
        return Ok(None);
    };
    let client_size = match current_client_size(hwnd) {
        Ok(size) => size,
        Err(_) => return Ok(None),
    };
    match geometry_for_client_size(client_size, profile) {
        Ok(mut geometry) => {
            geometry.hwnd_id = hwnd as usize;
            Ok(Some(geometry))
        }
        Err(_) => Ok(None),
    }
}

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
    fn reset_for_new_encoder(&mut self) {
        *self = Self::default();
    }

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
    let mut packet = Vec::with_capacity(RELAY_PACKET_HEADER_BYTES + unit.bytes.len());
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

    fn reset_for_new_encoder(&mut self) {
        self.init = None;
        self.media = None;
        self.skipped = 0;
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

    fn reset_for_new_encoder(&self) {
        self.pending.lock().unwrap().reset_for_new_encoder();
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
struct RelayEncoderCleanup {
    child: Option<Child>,
    audio: Option<AudioCapture>,
}

static RELAY_ENCODER_CLEANUP: OnceLock<std_mpsc::Sender<RelayEncoderCleanup>> = OnceLock::new();
static RELAY_ENCODER_CLEANUP_INIT: Mutex<()> = Mutex::new(());

fn ensure_relay_encoder_cleanup_worker() -> Result<()> {
    if RELAY_ENCODER_CLEANUP.get().is_some() {
        return Ok(());
    }
    let _initializing = RELAY_ENCODER_CLEANUP_INIT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if RELAY_ENCODER_CLEANUP.get().is_some() {
        return Ok(());
    }
    let (sender, receiver) = std_mpsc::channel::<RelayEncoderCleanup>();
    thread::Builder::new()
        .name("p2play-relay-cleanup".into())
        .spawn(move || {
            while let Ok(mut cleanup) = receiver.recv() {
                if let Some(child) = cleanup.child.as_mut() {
                    let _ = child.kill();
                }
                if let Some(mut audio) = cleanup.audio.take() {
                    audio.stop();
                }
                if let Some(mut child) = cleanup.child.take() {
                    let _ = child.wait();
                }
            }
        })
        .context("Could not start relay encoder cleanup worker")?;
    let _ = RELAY_ENCODER_CLEANUP.set(sender);
    Ok(())
}

fn enqueue_relay_encoder_cleanup(cleanup: RelayEncoderCleanup) {
    if cleanup.child.is_none() && cleanup.audio.is_none() {
        return;
    }
    if let Some(sender) = RELAY_ENCODER_CLEANUP.get() {
        match sender.send(cleanup) {
            Ok(()) => return,
            Err(error) => emergency_relay_encoder_cleanup(error.0),
        }
    } else {
        emergency_relay_encoder_cleanup(cleanup);
    }
}

fn emergency_relay_encoder_cleanup(mut cleanup: RelayEncoderCleanup) {
    // This path is only used if the persistent reaper has stopped. Terminate
    // without joining on the Tokio runtime; closing the child pipe lets the
    // detached game-audio worker exit on its own.
    if let Some(mut child) = cleanup.child.take() {
        let _ = child.kill();
        std::mem::forget(child);
    }
    if let Some(audio) = cleanup.audio.take() {
        std::mem::forget(audio);
    }
}

pub(crate) struct RelayEncoder {
    child: Option<Child>,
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
        let geometry = read_capture_geometry(pid, hwnd_id, profile)?;
        Self::start_with_client_size(session_id, pid, hwnd_id, geometry.client_size, profile)
    }

    fn start_with_client_size(
        session_id: &str,
        pid: u32,
        hwnd_id: usize,
        client_size: (i32, i32),
        profile: StreamProfile,
    ) -> Result<Self> {
        ensure_relay_encoder_cleanup_worker()?;
        if !window_belongs_to(pid, hwnd_id as HWND) {
            bail!("Game window changed before relay capture");
        }
        let (max_width, max_height, bitrate_mbps, gop, max_framerate) = profile.relay_limits();
        let (capture_width, capture_height) =
            fit_capture_canvas(client_size.0, client_size.1, max_width, max_height)?;
        eprintln!(
            "HTTPS relay {session_id}: capturing client {}x{} into {}x{} canvas",
            client_size.0, client_size.1, capture_width, capture_height
        );
        let capture_filter =
            build_gfxcapture_filter(hwnd_id, client_size, max_width, max_height, max_framerate)?;
        let bitrate = format!("{bitrate_mbps}M");
        let vbv = format!(
            "{}k",
            one_frame_vbv_buffer_kbits(bitrate_mbps, max_framerate)
        );
        let keyframe_expression = relay_keyframe_expression();
        let mut child = Command::new(ffmpeg_executable())
            .creation_flags(0x08000000) // CREATE_NO_WINDOW: no encoder console over the game.
            .args([
                "-hide_banner",
                "-loglevel",
                "warning",
                "-nostdin",
            ])
            .args(gpu_window_capture_args(&capture_filter))
            .args([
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
                "[p2play_video]",
                "-map",
                "0:a:0",
                // Preserve capture timestamps. CFR duplication can enqueue old
                // frames after a game stalls; it also hides its real frame rate.
                "-fps_mode:v",
                "vfr",
                "-c:v",
                "h264_nvenc",
                "-preset",
                "p4",
                "-multipass",
                "qres",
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
                &keyframe_expression,
                "-bf",
                "0",
                "-rc-lookahead",
                "0",
                "-spatial-aq",
                "1",
                "-aq-strength",
                "8",
                "-zerolatency",
                "1",
                "-forced-idr",
                "1",
                // NVENC's packed RGB input conversion uses BT.601 limited
                // range. Some FFmpeg builds copy the source's RGB VUI into
                // the H.264 SPS; correct it so phone decoders show true colors.
                "-bsf:v",
                "h264_metadata=video_full_range_flag=0:colour_primaries=1:transfer_characteristics=13:matrix_coefficients=6",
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
        let output = match child.stdout.take() {
            Some(output) => output,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                bail!("Relay capture has no output");
            }
        };
        // std pipes are blocking handles; tokio::fs performs their reads on the
        // blocking pool instead of blocking the signalling/input runtime.
        let output = tokio::fs::File::from_std(unsafe {
            std::fs::File::from_raw_handle(output.into_raw_handle())
        });
        let mut encoder = Self {
            child: Some(child),
            audio: None,
            output,
        };
        if let Some(stderr) = encoder.child.as_mut().and_then(|child| child.stderr.take()) {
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
            .as_mut()
            .context("Relay encoder process handle unavailable")?
            .stdin
            .take()
            .context("Relay audio input unavailable")?;
        match AudioCapture::start(pid, stdin) {
            Ok(audio) => encoder.audio = Some(audio),
            Err(error) => {
                encoder.stop_blocking();
                return Err(error.into());
            }
        }
        Ok(encoder)
    }

    fn stop_blocking(mut self) {
        if let Some(child) = self.child.as_mut() {
            let _ = child.kill();
        }
        if let Some(mut audio) = self.audio.take() {
            audio.stop();
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.wait();
        }
    }
}

impl Drop for RelayEncoder {
    fn drop(&mut self) {
        enqueue_relay_encoder_cleanup(RelayEncoderCleanup {
            child: self.child.take(),
            audio: self.audio.take(),
        });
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
    let target = GameWindowTarget::new(pid, hwnd_id as HWND)?;
    let hwnd_id = target.current() as usize;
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
    let input = InputWorker::start_scoped(target.clone());
    let input_queue = input.queue();
    let encoder_id = session_id.clone();
    let (mut encoder, initial_geometry) = tokio::task::spawn_blocking(move || {
        let geometry = read_capture_geometry(pid, hwnd_id, profile)?;
        let encoder = RelayEncoder::start_with_client_size(
            &encoder_id,
            pid,
            hwnd_id,
            geometry.client_size,
            profile,
        )?;
        Ok::<_, anyhow::Error>((encoder, geometry))
    })
    .await??;
    let mut geometry_detector = GeometryChangeDetector::new(initial_geometry, Instant::now());
    let mut geometry_poll = tokio::time::interval_at(
        tokio::time::Instant::now() + GEOMETRY_POLL_INTERVAL,
        GEOMETRY_POLL_INTERVAL,
    );
    geometry_poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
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
    let mut missing_window_since: Option<Instant> = None;
    let mut encoder_ended_at: Option<Instant> = None;
    let mut encoder_recoveries = 0u8;
    loop {
        let mut restart_for_geometry = None;
        tokio::select! {
            read = encoder.output.read(&mut buffer), if encoder_ended_at.is_none() => {
                let size = read.context("Game relay capture read failed")?;
                if size == 0 {
                    encoder_ended_at = Some(Instant::now());
                    eprintln!("HTTPS relay {session_id}: capture ended; waiting for a live game render surface");
                    continue;
                }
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
            _ = geometry_poll.tick() => {
                let poll_target = target.clone();
                let observed = tokio::task::spawn_blocking(move || {
                    poll_capture_geometry(&poll_target, profile)
                })
                .await
                .context("Relay geometry poll worker failed")??;
                match observed {
                    Some(geometry) => {
                        missing_window_since = None;
                        if let Some(stable) = geometry_detector.observe(geometry, Instant::now()) {
                            restart_for_geometry = Some(stable);
                        }
                        if encoder_ended_at.is_some_and(|since| since.elapsed() >= GEOMETRY_STABLE_DEBOUNCE)
                            && geometry_detector.last_restart.elapsed() >= GEOMETRY_RESTART_COOLDOWN {
                            if encoder_recoveries >= 3 {
                                bail!("Game capture repeatedly stopped despite a live render surface; check the graphics driver or game crash report");
                            }
                            restart_for_geometry = Some(geometry);
                        }
                    }
                    None => {
                        geometry_detector.invalid_sample();
                        let since = missing_window_since.get_or_insert_with(Instant::now);
                        if since.elapsed() >= Duration::from_secs(5) {
                            bail!("The game process is alive but its render window was unavailable for five seconds");
                        }
                    },
                }
            }
        }

        if let Some(stable_geometry) = restart_for_geometry {
            let previous_geometry = geometry_detector.current();
            let upload_for_restart = upload.clone();
            let restart_id = session_id.clone();
            let restart_target = target.clone();
            let restart_ended_encoder = encoder_ended_at.is_some();
            let (next_encoder, latest_geometry, restarted) =
                tokio::task::spawn_blocking(move || {
                    let Some(latest_geometry) = poll_capture_geometry(&restart_target, profile)?
                    else {
                        return Ok::<_, anyhow::Error>((encoder, None, false));
                    };
                    if (!restart_ended_encoder
                        && same_capture_surface(latest_geometry, previous_geometry))
                        || !same_capture_surface(latest_geometry, stable_geometry)
                    {
                        return Ok((encoder, Some(latest_geometry), false));
                    }

                    // Pending old units must be removed before a new init segment
                    // can reach the single ordered WebSocket writer. A unit the
                    // writer already popped completes before it can pop the new init.
                    upload_for_restart.reset_for_new_encoder();
                    encoder.stop_blocking();
                    let next = RelayEncoder::start_with_client_size(
                        &restart_id,
                        pid,
                        latest_geometry.hwnd_id,
                        latest_geometry.client_size,
                        profile,
                    )?;
                    Ok((next, Some(latest_geometry), true))
                })
                .await
                .context("Relay geometry restart worker failed")??;
            encoder = next_encoder;
            match (latest_geometry, restarted) {
                (Some(actual), true) => {
                    if encoder_ended_at.take().is_some() {
                        encoder_recoveries += 1;
                    }
                    eprintln!(
                        "HTTPS relay {session_id}: restarting encoder after stable game client geometry change {}x{} -> {}x{} (canvas {}x{} -> {}x{})",
                        previous_geometry.client_size.0,
                        previous_geometry.client_size.1,
                        actual.client_size.0,
                        actual.client_size.1,
                        previous_geometry.canvas_size.0,
                        previous_geometry.canvas_size.1,
                        actual.canvas_size.0,
                        actual.canvas_size.1,
                    );
                    packetizer.reset_for_new_encoder();
                    geometry_detector.restarted(actual, Instant::now());
                    logged_skips = 0;
                    media_units = 0;
                    largest_unit_bytes = 0;
                    last_unit_report = Instant::now();
                }
                (Some(actual), false) => {
                    geometry_detector.observe(actual, Instant::now());
                }
                (None, false) => geometry_detector.invalid_sample(),
                (None, true) => unreachable!("a restarted encoder has validated geometry"),
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        geometry_for_client_size, relay_keyframe_expression, FragmentedMp4Packetizer,
        GeometryChangeDetector, Mp4Unit, PendingRelayUnits, RelayUploadQueue, MAX_RELAY_UNIT_BYTES,
        MAX_RELAY_WS_MESSAGE_BYTES, RELAY_KEYFRAME_INTERVAL_MILLIS, RELAY_PACKET_HEADER_BYTES,
    };
    use crate::media::StreamProfile;
    use std::time::{Duration, Instant};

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
    fn phone_relay_requests_125ms_idrs_and_uses_eight_frame_gop_at_60fps() {
        let (width, height, bitrate_mbps, gop, max_framerate) = StreamProfile::Phone.relay_limits();
        assert_eq!(
            (width, height, bitrate_mbps, gop, max_framerate),
            (1280, 720, 5, 8, 60)
        );
        assert_eq!(RELAY_KEYFRAME_INTERVAL_MILLIS, 125);
        assert_eq!(
            relay_keyframe_expression(),
            "expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+0.125))"
        );
        // At 60fps, the first frame on or after 125ms is the eighth frame.
        assert_eq!((125 * max_framerate + 999) / 1000, 8);
        assert_eq!(8 * 1000 / max_framerate, 133);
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
    fn packetizer_reset_discards_partial_boxes_from_the_previous_encoder() {
        let mut packetizer = FragmentedMp4Packetizer::default();
        packetizer
            .push(&[0, 0, 0, 12, b'f', b't', b'y', b'p'])
            .unwrap();
        packetizer.reset_for_new_encoder();

        let moof_without_init = [0, 0, 0, 9, b'm', b'o', b'o', b'f', 0];
        assert!(packetizer.push(&moof_without_init).is_err());
    }

    #[test]
    fn observed_246619_byte_fragment_is_accepted_as_complete_media() {
        const OBSERVED_FRAGMENT_BYTES: usize = 246_619;

        let mut packetizer = FragmentedMp4Packetizer::default();
        let moof = box_bytes(b"moof", &[3]);
        let mut init = box_bytes(b"ftyp", &[0; 4]);
        init.extend(box_bytes(b"moov", &[1, 2]));
        init.extend_from_slice(&moof);
        assert_eq!(packetizer.push(&init).unwrap().len(), 1);

        let mdat_body_len = OBSERVED_FRAGMENT_BYTES - moof.len() - 8;
        let media = packetizer
            .push(&box_bytes(b"mdat", &vec![0; mdat_body_len]))
            .unwrap();
        assert_eq!(media.len(), 1);
        assert_eq!(media[0].kind, 1);
        assert_eq!(media[0].bytes.len(), OBSERVED_FRAGMENT_BYTES);
        assert_eq!(
            super::wire_unit(media.into_iter().next().unwrap()).len(),
            OBSERVED_FRAGMENT_BYTES + RELAY_PACKET_HEADER_BYTES
        );
    }

    #[test]
    fn geometry_change_waits_for_stability_and_restart_cooldown() {
        let start = Instant::now();
        let initial = geometry_for_client_size((2048, 1280), StreamProfile::Phone).unwrap();
        let widescreen = geometry_for_client_size((1920, 1080), StreamProfile::Phone).unwrap();
        assert_eq!(initial.canvas_size, (1152, 720));
        assert_eq!(widescreen.canvas_size, (1280, 720));

        let mut detector = GeometryChangeDetector::new(initial, start);
        assert_eq!(
            detector.observe(widescreen, start + Duration::from_millis(500)),
            None
        );
        assert_eq!(
            detector.observe(widescreen, start + Duration::from_secs(1)),
            None
        );
        assert_eq!(
            detector.observe(widescreen, start + Duration::from_millis(1500)),
            None
        );
        assert_eq!(
            detector.observe(widescreen, start + Duration::from_secs(2)),
            Some(widescreen)
        );

        detector.restarted(widescreen, start + Duration::from_secs(2));
        assert_eq!(
            detector.observe(widescreen, start + Duration::from_secs(3)),
            None
        );
    }

    #[test]
    fn geometry_detector_ignores_same_canvas_jitter_and_transient_sizes() {
        let start = Instant::now();
        let initial = geometry_for_client_size((2048, 1280), StreamProfile::Phone).unwrap();
        let jitter = geometry_for_client_size((2040, 1275), StreamProfile::Phone).unwrap();
        let widescreen = geometry_for_client_size((1920, 1080), StreamProfile::Phone).unwrap();
        let mut detector = GeometryChangeDetector::new(initial, start);

        assert_eq!(initial.canvas_size, jitter.canvas_size);
        assert_eq!(
            detector.observe(jitter, start + Duration::from_millis(500)),
            None
        );
        assert_eq!(
            detector.observe(widescreen, start + Duration::from_secs(1)),
            None
        );
        assert_eq!(
            detector.observe(initial, start + Duration::from_millis(1250)),
            None
        );
        assert_eq!(
            detector.observe(widescreen, start + Duration::from_millis(1500)),
            None
        );
        assert_eq!(
            detector.observe(widescreen, start + Duration::from_millis(2500)),
            Some(widescreen)
        );
    }

    #[test]
    fn replacement_game_window_restarts_even_when_resolution_is_unchanged() {
        let start = Instant::now();
        let mut initial = geometry_for_client_size((1920, 1080), StreamProfile::Phone).unwrap();
        initial.hwnd_id = 1;
        let mut replacement = initial;
        replacement.hwnd_id = 2;
        let mut detector = GeometryChangeDetector::new(initial, start);
        assert_eq!(
            detector.observe(replacement, start + Duration::from_secs(1)),
            None
        );
        assert_eq!(
            detector.observe(replacement, start + Duration::from_secs(2)),
            Some(replacement)
        );
        detector.restarted(replacement, start + Duration::from_secs(2));
        assert_eq!(
            detector.observe(replacement, start + Duration::from_secs(3)),
            None
        );
    }

    #[test]
    fn maximum_size_complete_fragment_fits_the_api_message_budget() {
        let mut packetizer = FragmentedMp4Packetizer::default();
        let mut init = box_bytes(b"ftyp", &[0; 4]);
        init.extend(box_bytes(b"moov", &[1, 2]));
        let moof = box_bytes(b"moof", &[3]);
        let mdat_body_len = MAX_RELAY_UNIT_BYTES - moof.len() - 8;
        init.extend_from_slice(&moof);
        let units = packetizer.push(&init).unwrap();
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].kind, 0);

        let exact_limit = box_bytes(b"mdat", &vec![0; mdat_body_len]);
        // A split read may contain part of a box, but must never turn that
        // partial encoded data into a recoverable/keyframe media unit.
        assert!(packetizer.push(&exact_limit[..100]).unwrap().is_empty());
        let media = packetizer.push(&exact_limit[100..]).unwrap();
        assert_eq!(media.len(), 1);
        assert_eq!(media[0].kind, 1);
        assert_eq!(media[0].bytes.len(), MAX_RELAY_UNIT_BYTES);
        assert_eq!(
            super::wire_unit(media.into_iter().next().unwrap()).len(),
            MAX_RELAY_WS_MESSAGE_BYTES
        );

        let mut packetizer = FragmentedMp4Packetizer::default();
        let mut next_fragment = box_bytes(b"ftyp", &[0; 4]);
        next_fragment.extend(box_bytes(b"moov", &[1, 2]));
        next_fragment.extend_from_slice(&moof);
        packetizer.push(&next_fragment).unwrap();
        let over_limit = box_bytes(b"mdat", &vec![0; mdat_body_len + 1]);
        let error = packetizer.push(&over_limit).unwrap_err();
        assert!(error.to_string().contains(&format!(
            "{} bytes (limit {})",
            MAX_RELAY_UNIT_BYTES + 1,
            MAX_RELAY_UNIT_BYTES
        )));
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

    #[tokio::test]
    async fn encoder_restart_clears_unsent_old_units_before_new_init_and_media() {
        let queue = RelayUploadQueue::default();
        queue.push(Mp4Unit {
            kind: 0,
            bytes: vec![1],
        });
        queue.push(Mp4Unit {
            kind: 1,
            bytes: vec![2],
        });

        // The single writer may already own one old unit; that send completes
        // before it asks the queue for anything after the restart.
        let old_in_flight = queue.next().await;
        assert_eq!(old_in_flight.bytes, vec![1]);
        queue.reset_for_new_encoder();
        queue.push(Mp4Unit {
            kind: 0,
            bytes: vec![3],
        });
        queue.push(Mp4Unit {
            kind: 1,
            bytes: vec![4],
        });

        let new_init = queue.next().await;
        let new_media = queue.next().await;
        assert_eq!((new_init.kind, new_init.bytes), (0, vec![3]));
        assert_eq!((new_media.kind, new_media.bytes), (1, vec![4]));
    }
}
