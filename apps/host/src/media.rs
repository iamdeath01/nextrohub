use crate::audio::AudioCapture;
use crate::game::window_belongs_to;
use crate::stream_quality::{QualityController, StreamFeedback, StreamQualityStatus};
use anyhow::{bail, Context, Result};
use std::io::{BufRead, BufReader};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use webrtc::rtp::packet::Packet;
use webrtc::track::track_local::track_local_static_rtp::TrackLocalStaticRTP;
use webrtc::track::track_local::TrackLocalWriter;
use webrtc::util::Unmarshal;
use windows_sys::Win32::Foundation::{HWND, RECT};
use windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamProfile {
    Phone,
    Pc,
}

impl StreamProfile {
    pub fn from_wire(value: Option<&str>) -> Self {
        if value == Some("phone") {
            Self::Phone
        } else {
            Self::Pc
        }
    }

    fn webrtc_limits(self) -> (u32, u32, u32, u32, &'static str) {
        match self {
            // Keep phone traffic at the earlier 720p/5 Mbps profile. Baseline
            // H.264 is broadly hardware-decoded by Safari and Android browsers.
            Self::Phone => (1280, 720, 5, 60, "3.2"),
            Self::Pc => (1920, 1080, 10, 60, "4.2"),
        }
    }

    pub fn relay_limits(self) -> (u32, u32, u32, u32, u32) {
        match self {
            // Hardware-only capture no longer needs the 30fps CPU workaround.
            // Keep phone output at 720p and bound the relay fragment duration;
            // VFR sends fresh source frames without duplicating a slow game.
            Self::Phone => (1280, 720, 5, 8, 60),
            Self::Pc => (1280, 720, 5, 12, 60),
        }
    }

    pub fn h264_fmtp(self) -> String {
        let level = if self == Self::Phone { "20" } else { "2a" };
        format!("level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42c0{level}")
    }
}

pub struct Media {
    session_id: String,
    profile: StreamProfile,
    capture_client_size: (i32, i32),
    capture_canvas: (u32, u32),
    started_at: Instant,
    stopped: bool,
    video: Arc<Mutex<Child>>,
    video_config: VideoEncoderConfig,
    encoder_bitrate_mbps: Arc<AtomicU32>,
    audio: Child,
    capture: AudioCapture,
    stop: watch::Sender<bool>,
    forwarding: Vec<JoinHandle<()>>,
    video_packets: Arc<AtomicU64>,
    audio_packets: Arc<AtomicU64>,
    source_ssrc: Arc<AtomicU32>,
    source_ssrc_initialized: Arc<AtomicBool>,
    source_epoch: Arc<AtomicU64>,
    last_keyframe_epoch: Arc<AtomicU64>,
    quarantined_ssrc: Arc<AtomicU32>,
    quarantine_active: Arc<AtomicBool>,
    quality_task: Option<JoinHandle<()>>,
    quality_status: Option<watch::Sender<StreamQualityStatus>>,
    shutting_down: Arc<AtomicBool>,
}

#[derive(Clone)]
struct VideoEncoderConfig {
    ffmpeg: PathBuf,
    session_id: String,
    capture_filter: String,
    video_url: String,
    level: String,
    gop: String,
    max_framerate: u32,
    next_source_ssrc: Arc<AtomicU32>,
}

#[derive(Clone)]
struct RtpTracking {
    source_ssrc: Arc<AtomicU32>,
    source_ssrc_initialized: Arc<AtomicBool>,
    source_epoch: Arc<AtomicU64>,
    last_keyframe_epoch: Arc<AtomicU64>,
    quarantined_ssrc: Arc<AtomicU32>,
    quarantine_active: Arc<AtomicBool>,
}

impl Media {
    pub async fn start(
        session_id: &str,
        hwnd: usize,
        pid: u32,
        video_track: Arc<TrackLocalStaticRTP>,
        audio_track: Arc<TrackLocalStaticRTP>,
        profile: StreamProfile,
    ) -> Result<Self> {
        if !window_belongs_to(pid, hwnd as windows_sys::Win32::Foundation::HWND) {
            bail!("Refusing capture: the game window handle no longer belongs to the launched game process");
        }

        let (max_width, max_height, bitrate_mbps, gop, level) = profile.webrtc_limits();
        let max_framerate = 60;
        let client_size = current_client_size(hwnd as HWND)?;
        let capture_filter =
            build_gfxcapture_filter(hwnd, client_size, max_width, max_height, max_framerate)?;
        let (capture_width, capture_height) =
            fit_capture_canvas(client_size.0, client_size.1, max_width, max_height)?;
        eprintln!(
            "Session {session_id}: game client {}x{}, capture canvas {}x{}",
            client_size.0, client_size.1, capture_width, capture_height
        );

        let video_socket = UdpSocket::bind("127.0.0.1:0").await?;
        let audio_socket = UdpSocket::bind("127.0.0.1:0").await?;
        let video_port = video_socket.local_addr()?.port();
        let audio_port = audio_socket.local_addr()?.port();
        let (stop, _) = watch::channel(false);
        let video_packets = Arc::new(AtomicU64::new(0));
        let audio_packets = Arc::new(AtomicU64::new(0));
        let source_ssrc = Arc::new(AtomicU32::new(0));
        let source_ssrc_initialized = Arc::new(AtomicBool::new(false));
        let source_epoch = Arc::new(AtomicU64::new(0));
        let last_keyframe_epoch = Arc::new(AtomicU64::new(0));
        let quarantined_ssrc = Arc::new(AtomicU32::new(0));
        let quarantine_active = Arc::new(AtomicBool::new(false));
        let video_task = tokio::spawn(forward_rtp(
            video_socket,
            video_track,
            stop.subscribe(),
            video_packets.clone(),
            Some(RtpTracking {
                source_ssrc: source_ssrc.clone(),
                source_ssrc_initialized: source_ssrc_initialized.clone(),
                source_epoch: source_epoch.clone(),
                last_keyframe_epoch: last_keyframe_epoch.clone(),
                quarantined_ssrc: quarantined_ssrc.clone(),
                quarantine_active: quarantine_active.clone(),
            }),
        ));
        let audio_task = tokio::spawn(forward_rtp(
            audio_socket,
            audio_track,
            stop.subscribe(),
            audio_packets.clone(),
            None,
        ));
        let ffmpeg = ffmpeg_executable();
        // Capture only the validated game HWND. gfxcapture uses Windows
        // Graphics Capture and can see modern DirectX surfaces that gdigrab
        // misses; never capture a monitor or the desktop.
        let video_url = format!("rtp://127.0.0.1:{video_port}?pkt_size=1200");
        let video_config = VideoEncoderConfig {
            ffmpeg,
            session_id: session_id.to_owned(),
            capture_filter,
            video_url,
            level: level.to_owned(),
            gop: gop.to_string(),
            max_framerate,
            next_source_ssrc: Arc::new(AtomicU32::new(
                (uuid::Uuid::new_v4().as_u128() as u32).max(1),
            )),
        };
        let mut video = match spawn_video_encoder(&video_config, bitrate_mbps) {
            Ok(video) => video,
            Err(error) => {
                let _ = stop.send(true);
                video_task.abort();
                audio_task.abort();
                return Err(error);
            }
        };

        let audio_url = format!("rtp://127.0.0.1:{audio_port}?pkt_size=1200");
        let audio_result = Command::new(&video_config.ffmpeg)
            .creation_flags(0x08000000)
            .args([
                "-hide_banner",
                "-loglevel",
                "warning",
                "-f",
                "f32le",
                "-ar",
                "48000",
                "-ac",
                "2",
                "-i",
                "pipe:0",
                "-vn",
                "-c:a",
                "libopus",
                "-application",
                "lowdelay",
                "-frame_duration",
                "20",
                "-b:a",
                "128k",
                "-f",
                "rtp",
                &audio_url,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn();
        let mut audio = match audio_result {
            Ok(child) => child,
            Err(error) => {
                let _ = stop.send(true);
                video_task.abort();
                audio_task.abort();
                stop_child(&mut video);
                return Err(error).context("Could not start FFmpeg Opus encoder");
            }
        };
        if let Some(stderr) = audio.stderr.take() {
            let log_id = session_id.to_owned();
            let _ = std::thread::Builder::new()
                .name("p2play-audio-log".into())
                .spawn(move || {
                    for line in BufReader::new(stderr).lines() {
                        match line {
                            Ok(line) => eprintln!("Session {log_id} FFmpeg audio: {line}"),
                            Err(error) => {
                                eprintln!(
                                    "Session {log_id} FFmpeg audio stderr read failed: {error}"
                                );
                                break;
                            }
                        }
                    }
                });
        }
        let audio_stdin = match audio.stdin.take() {
            Some(stdin) => stdin,
            None => {
                let _ = stop.send(true);
                video_task.abort();
                audio_task.abort();
                stop_child(&mut video);
                let _ = audio.kill();
                let _ = audio.wait();
                bail!("FFmpeg Opus stdin unavailable");
            }
        };
        let capture = match AudioCapture::start(pid, audio_stdin) {
            Ok(capture) => capture,
            Err(error) => {
                let _ = stop.send(true);
                video_task.abort();
                audio_task.abort();
                stop_child(&mut video);
                let _ = audio.kill();
                let _ = audio.wait();
                return Err(error);
            }
        };
        let video = Arc::new(Mutex::new(video));
        let mut media = Self {
            session_id: session_id.to_owned(),
            profile,
            capture_client_size: client_size,
            capture_canvas: (capture_width, capture_height),
            started_at: Instant::now(),
            stopped: false,
            video,
            video_config,
            encoder_bitrate_mbps: Arc::new(AtomicU32::new(bitrate_mbps)),
            audio,
            capture,
            stop,
            forwarding: vec![video_task, audio_task],
            video_packets,
            audio_packets,
            source_ssrc,
            source_ssrc_initialized,
            source_epoch,
            last_keyframe_epoch,
            quarantined_ssrc,
            quarantine_active,
            quality_task: None,
            quality_status: None,
            shutting_down: Arc::new(AtomicBool::new(false)),
        };
        tokio::time::sleep(std::time::Duration::from_millis(750)).await;
        if let Some(status) = lock_child(&media.video).try_wait()? {
            bail!("Game capture/NVENC exited immediately with {status}");
        }
        if let Some(status) = media.audio.try_wait()? {
            bail!("Game audio/Opus exited immediately with {status}");
        }
        Ok(media)
    }

    pub(crate) fn capture_geometry(&self) -> ((i32, i32), (u32, u32)) {
        (self.capture_client_size, self.capture_canvas)
    }

    /// Start bounded feedback-driven bitrate adaptation for the current video
    /// encoder. Capture dimensions and frame timing remain fixed throughout.
    pub fn enable_quality(
        &mut self,
        feedback: watch::Receiver<Option<StreamFeedback>>,
    ) -> watch::Receiver<StreamQualityStatus> {
        if let Some(status) = &self.quality_status {
            return status.subscribe();
        }

        let (baseline_mbps, maximum_mbps) = match self.profile() {
            StreamProfile::Phone => (5, 9),
            StreamProfile::Pc => (10, 16),
        };
        let controller = QualityController::new(baseline_mbps, 2, maximum_mbps);
        let (status_tx, status_rx) = watch::channel(controller.waiting_status());
        self.quality_status = Some(status_tx.clone());
        self.quality_task = Some(tokio::spawn(run_quality_controller(
            self.session_id.clone(),
            self.video.clone(),
            self.video_config.clone(),
            self.encoder_bitrate_mbps.clone(),
            feedback,
            self.stop.subscribe(),
            self.shutting_down.clone(),
            status_tx,
            controller,
            self.source_ssrc.clone(),
            self.source_ssrc_initialized.clone(),
            self.source_epoch.clone(),
            self.last_keyframe_epoch.clone(),
            self.quarantined_ssrc.clone(),
            self.quarantine_active.clone(),
        )));
        status_rx
    }

    fn profile(&self) -> StreamProfile {
        self.profile
    }

    pub fn packet_counts(&self) -> (u64, u64) {
        (
            self.video_packets.load(Ordering::Relaxed),
            self.audio_packets.load(Ordering::Relaxed),
        )
    }

    pub fn stop(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.shutting_down.store(true, Ordering::Release);
        let _ = self.stop.send(true);
        if let Some(task) = self.quality_task.take() {
            task.abort();
        }
        for task in self.forwarding.drain(..) {
            task.abort();
        }
        self.capture.stop();
        let (video_packets, audio_packets) = self.packet_counts();
        eprintln!(
            "Session {} media stopped after {} ms; video RTP packets={}, audio RTP packets={}",
            self.session_id,
            self.started_at.elapsed().as_millis(),
            video_packets,
            audio_packets
        );
        stop_child(&mut lock_child(&self.video));
        let _ = self.audio.kill();
        let _ = self.audio.wait();
    }
}

pub(crate) fn current_client_size(hwnd: HWND) -> Result<(i32, i32)> {
    if hwnd.is_null() {
        bail!("Cannot size capture: the game window handle is null");
    }
    let mut rect = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut rect) } == 0 {
        bail!("Cannot size capture: GetClientRect failed for the game window");
    }
    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    if width <= 0 || height <= 0 || width > 16384 || height > 16384 {
        bail!("Cannot size capture: invalid game client dimensions {width}x{height}");
    }
    Ok((width, height))
}

pub(crate) fn fit_capture_canvas(
    client_width: i32,
    client_height: i32,
    max_width: u32,
    max_height: u32,
) -> Result<(u32, u32)> {
    anyhow::ensure!(
        client_width > 0 && client_height > 0,
        "Game client dimensions must be positive"
    );
    anyhow::ensure!(
        max_width >= 2 && max_height >= 2,
        "Capture profile dimensions must be at least 2x2"
    );

    let width = client_width as u64;
    let height = client_height as u64;
    let max_width = max_width as u64;
    let max_height = max_height as u64;
    let (width, height) = if width <= max_width && height <= max_height {
        (width, height)
    } else if width * max_height >= height * max_width {
        (max_width, height * max_width / width)
    } else {
        (width * max_height / height, max_height)
    };
    let width = (width as u32) & !1;
    let height = (height as u32) & !1;
    anyhow::ensure!(
        width >= 2 && height >= 2,
        "Game client dimensions are too small for an even-sized capture canvas"
    );
    Ok((width, height))
}

pub(crate) fn build_gfxcapture_filter(
    hwnd: usize,
    client_size: (i32, i32),
    max_width: u32,
    max_height: u32,
    max_framerate: u32,
) -> Result<String> {
    anyhow::ensure!(hwnd != 0, "Cannot capture a null game window handle");
    anyhow::ensure!(max_framerate > 0, "Capture frame rate must be positive");
    let (width, height) = fit_capture_canvas(client_size.0, client_size.1, max_width, max_height)?;
    Ok(format!(
        "gfxcapture=hwnd={hwnd}:width={width}:height={height}:capture_cursor=0:capture_border=0:display_border=0:resize_mode=scale_aspect:max_framerate={max_framerate}"
    ))
}

/// The lavfi *demuxer* creates its own filter graph and does not inherit
/// -filter_hw_device. Put the capture source in the output filter graph so
/// Windows capture and NVENC share the NVIDIA D3D11 device, including on hybrid
/// laptops. gfxcapture already scales on the GPU; NVENC accepts its BGRA
/// D3D11 texture directly and performs RGB -> 4:2:0 conversion in hardware.
/// No frame download, CPU scaling, or upload is needed.
pub(crate) fn gpu_window_capture_args(capture_filter: &str) -> Vec<String> {
    vec![
        "-init_hw_device".into(),
        "d3d11va=p2play_gpu:,vendor_id=0x10de".into(),
        "-filter_hw_device".into(),
        "p2play_gpu".into(),
        "-filter_complex".into(),
        format!("{capture_filter},setparams=range=limited:colorspace=smpte170m:color_primaries=bt709:color_trc=iec61966-2-1[p2play_video]"),
    ]
}

pub(crate) fn one_frame_vbv_buffer_kbits(bitrate_mbps: u32, max_framerate: u32) -> u32 {
    assert!(max_framerate > 0, "capture frame rate must be positive");
    let bitrate_kbits_per_second = bitrate_mbps * 1000;
    (bitrate_kbits_per_second + max_framerate - 1) / max_framerate
}

#[cfg(test)]
mod profile_tests {
    use super::{
        build_gfxcapture_filter, fit_capture_canvas, one_frame_vbv_buffer_kbits, StreamProfile,
    };

    #[test]
    fn phone_profile_uses_the_lower_bandwidth_stream() {
        assert_eq!(
            StreamProfile::Phone.webrtc_limits(),
            (1280, 720, 5, 60, "3.2")
        );
        assert_eq!(StreamProfile::Phone.relay_limits(), (1280, 720, 5, 8, 60));
    }

    #[test]
    fn pc_profile_keeps_the_full_resolution_stream() {
        assert_eq!(
            StreamProfile::Pc.webrtc_limits(),
            (1920, 1080, 10, 60, "4.2")
        );
        assert_eq!(StreamProfile::Pc.relay_limits(), (1280, 720, 5, 12, 60));
    }

    #[test]
    fn unknown_stream_profiles_fall_back_to_pc() {
        assert_eq!(StreamProfile::from_wire(None), StreamProfile::Pc);
        assert_eq!(StreamProfile::from_wire(Some("other")), StreamProfile::Pc);
        assert_eq!(
            StreamProfile::from_wire(Some("phone")),
            StreamProfile::Phone
        );
    }

    #[test]
    fn advertised_codec_matches_baseline_encoder_and_profile_level() {
        assert!(StreamProfile::Phone
            .h264_fmtp()
            .contains("profile-level-id=42c020"));
        assert!(StreamProfile::Pc
            .h264_fmtp()
            .contains("profile-level-id=42c02a"));
    }

    #[test]
    fn capture_canvas_uses_current_16_by_9_client_dimensions() {
        assert_eq!(
            fit_capture_canvas(1920, 1080, 1920, 1080).unwrap(),
            (1920, 1080)
        );
        assert_eq!(
            fit_capture_canvas(1920, 1080, 1280, 720).unwrap(),
            (1280, 720)
        );
    }

    #[test]
    fn capture_canvas_fits_16_by_10_without_stretching_or_cropping() {
        assert_eq!(
            fit_capture_canvas(1920, 1200, 1920, 1080).unwrap(),
            (1728, 1080)
        );
        let filter = build_gfxcapture_filter(42, (1920, 1200), 1920, 1080, 60).unwrap();
        assert!(filter.contains(":width=1728:height=1080:"));
        assert!(filter.contains(":resize_mode=scale_aspect:"));
        assert!(!filter.contains("crop"));
    }

    #[test]
    fn native_2048_by_1280_game_fits_capture_without_changing_its_aspect() {
        assert_eq!(
            fit_capture_canvas(2048, 1280, 1920, 1080).unwrap(),
            (1728, 1080)
        );
        let filter = build_gfxcapture_filter(42, (2048, 1280), 1920, 1080, 60).unwrap();
        assert!(filter.contains(":width=1728:height=1080:"));
        assert!(filter.contains(":resize_mode=scale_aspect:"));
        assert!(!filter.contains("crop"));
    }

    #[test]
    fn capture_canvas_bounds_odd_ultrawide_and_portrait_clients() {
        let (wide_width, wide_height) = fit_capture_canvas(2561, 1081, 1920, 1080).unwrap();
        assert_eq!((wide_width, wide_height), (1920, 810));
        let (portrait_width, portrait_height) = fit_capture_canvas(1080, 1920, 1920, 1080).unwrap();
        assert_eq!((portrait_width, portrait_height), (606, 1080));
        for value in [wide_width, wide_height, portrait_width, portrait_height] {
            assert_eq!(value % 2, 0, "capture dimensions must be encoder-safe");
        }
        assert_eq!(
            fit_capture_canvas(1919, 1079, 1920, 1080).unwrap(),
            (1918, 1078)
        );
    }

    #[test]
    fn capture_canvas_rejects_invalid_tiny_or_null_inputs() {
        assert!(fit_capture_canvas(0, 1080, 1920, 1080).is_err());
        assert!(fit_capture_canvas(1080, 0, 1920, 1080).is_err());
        assert!(fit_capture_canvas(1, 1, 1920, 1080).is_err());
        assert!(fit_capture_canvas(1920, 1080, 1, 1080).is_err());
        assert!(build_gfxcapture_filter(0, (1920, 1080), 1920, 1080, 60).is_err());
    }

    #[test]
    fn capture_graph_binds_nvidia_device_and_keeps_frames_on_gpu() {
        let filter = build_gfxcapture_filter(42, (1920, 1080), 1280, 720, 60).unwrap();
        let args = super::gpu_window_capture_args(&filter);
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-init_hw_device", "d3d11va=p2play_gpu:,vendor_id=0x10de"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-filter_hw_device", "p2play_gpu"]));
        assert!(args.windows(2).any(|pair| pair[0] == "-filter_complex"
            && pair[1].starts_with(&filter)
            && pair[1].ends_with("[p2play_video]")));
        assert!(args
            .join(" ")
            .contains("setparams=range=limited:colorspace=smpte170m"));
        let joined = args.join(" ");
        for forbidden in ["hwdownload", "hwupload", "lavfi", "monitor_idx", "gdigrab"] {
            assert!(!joined.contains(forbidden));
        }
    }

    #[test]
    fn relay_phone_filter_caps_capture_at_60fps_without_changing_aspect() {
        let filter = build_gfxcapture_filter(42, (1920, 1080), 1280, 720, 60).unwrap();
        assert!(filter.contains(":width=1280:height=720:"));
        assert!(filter.contains(":resize_mode=scale_aspect:max_framerate=60"));
    }

    #[test]
    fn low_latency_vbv_buffer_is_about_one_frame() {
        assert_eq!(one_frame_vbv_buffer_kbits(4, 30), 134);
        assert_eq!(one_frame_vbv_buffer_kbits(5, 60), 84);
    }
}

impl Drop for Media {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn ffmpeg_executable() -> PathBuf {
    if let Some(path) = std::env::var_os("P2PLAY_FFMPEG") {
        return PathBuf::from(path);
    }
    if let Ok(self_path) = std::env::current_exe() {
        if let Some(neighbor) = self_path.parent().map(|dir| dir.join("ffmpeg.exe")) {
            if neighbor.is_file() {
                return neighbor;
            }
        }
    }
    // Winget updates PATH for new processes; a running first-run GUI also
    // checks its stable app link immediately after installation.
    if let Some(local_data) = std::env::var_os("LOCALAPPDATA") {
        let link = PathBuf::from(local_data).join("Microsoft/WinGet/Links/ffmpeg.exe");
        if link.is_file() {
            return link;
        }
    }
    PathBuf::from("ffmpeg")
}

fn lock_child(child: &Arc<Mutex<Child>>) -> MutexGuard<'_, Child> {
    child
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn stop_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn spawn_video_encoder(config: &VideoEncoderConfig, bitrate_mbps: u32) -> Result<Child> {
    let source_ssrc = allocate_encoder_ssrc(&config.next_source_ssrc).to_string();
    eprintln!(
        "Session {}: starting video encoder at {bitrate_mbps} Mbps, source SSRC {source_ssrc}",
        config.session_id
    );
    let bitrate = format!("{bitrate_mbps}M");
    let vbv_buffer = format!(
        "{}k",
        one_frame_vbv_buffer_kbits(bitrate_mbps, config.max_framerate)
    );
    let mut video = Command::new(&config.ffmpeg)
        .creation_flags(0x08000000) // CREATE_NO_WINDOW: capture runs in the background.
        .args(["-hide_banner", "-loglevel", "warning", "-nostdin"])
        .args(gpu_window_capture_args(&config.capture_filter))
        .args([
            "-map",
            "[p2play_video]",
            // Send fresh captured frames with their original timing rather
            // than generating a backlog of duplicate frames after a stall.
            "-fps_mode:v",
            "vfr",
            "-c:v",
            "h264_nvenc",
            "-preset",
            "p4",
            // Quarter-resolution first pass distributes the current frame's
            // bit budget more accurately. No future-frame lookahead/B frames.
            "-multipass",
            "qres",
            "-tune",
            "ull",
            "-profile:v",
            "baseline",
            "-level:v",
            &config.level,
            "-rc",
            "cbr",
            "-b:v",
            &bitrate,
            "-maxrate",
            &bitrate,
            "-bufsize",
            &vbv_buffer,
            "-g",
            &config.gop,
            "-force_key_frames:v",
            "expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+1))",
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
            "-bsf:v",
            "h264_metadata=video_full_range_flag=0:colour_primaries=1:transfer_characteristics=13:matrix_coefficients=6,dump_extra=freq=keyframe",
            "-an",
            "-f",
            "rtp",
            "-ssrc",
            &source_ssrc,
            &config.video_url,
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("Could not start FFmpeg at {}", config.ffmpeg.display()))?;
    if let Some(stderr) = video.stderr.take() {
        let log_id = config.session_id.clone();
        let _ = std::thread::Builder::new()
            .name("p2play-video-log".into())
            .spawn(move || {
                for line in BufReader::new(stderr).lines() {
                    match line {
                        Ok(line) => eprintln!("Session {log_id} FFmpeg video: {line}"),
                        Err(error) => {
                            eprintln!("Session {log_id} FFmpeg stderr read failed: {error}");
                            break;
                        }
                    }
                }
            });
    }
    Ok(video)
}

fn allocate_encoder_ssrc(counter: &AtomicU32) -> u32 {
    // Cloned profiles share this random-seeded counter. Every adjacent spawn,
    // including rollback, differs from the retired source being quarantined.
    // Zero is FFmpeg's automatic-ID sentinel and must never be emitted.
    counter
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
            Some(current.wrapping_add(1).max(1))
        })
        .expect("encoder source counter always advances")
}

fn spawn_checked_video_encoder(config: &VideoEncoderConfig, bitrate_mbps: u32) -> Result<Child> {
    let mut child = spawn_video_encoder(config, bitrate_mbps)?;
    std::thread::sleep(Duration::from_millis(350));
    match child.try_wait() {
        Ok(Some(status)) => {
            let _ = child.wait();
            bail!("FFmpeg exited during encoder restart with {status}");
        }
        Ok(None) => Ok(child),
        Err(error) => {
            stop_child(&mut child);
            Err(error).context("Could not check restarted FFmpeg encoder")
        }
    }
}

/// Start one encoder profile. The async caller confirms a keyframe and retries
/// the previous rate if startup fails.
fn restart_video_encoder(
    video: &Arc<Mutex<Child>>,
    config: &VideoEncoderConfig,
    bitrate_mbps: u32,
    source_ssrc: &AtomicU32,
    source_ssrc_initialized: &AtomicBool,
    source_epoch: &AtomicU64,
    quarantined_ssrc: &AtomicU32,
    quarantine_active: &AtomicBool,
    shutting_down: &AtomicBool,
) -> Result<u64> {
    let mut current = lock_child(video);
    let epoch_before = source_epoch.load(Ordering::Acquire);
    if shutting_down.load(Ordering::Acquire) {
        bail!("Media is stopping");
    }

    if source_ssrc_initialized.load(Ordering::Acquire) {
        quarantined_ssrc.store(source_ssrc.load(Ordering::Acquire), Ordering::Release);
        quarantine_active.store(true, Ordering::Release);
    }

    let _ = current.kill();
    let _ = current.wait();
    if shutting_down.load(Ordering::Acquire) {
        bail!("Media is stopping");
    }

    let next = spawn_checked_video_encoder(config, bitrate_mbps)?;
    if shutting_down.load(Ordering::Acquire) {
        let mut next = next;
        stop_child(&mut next);
        bail!("Media is stopping");
    }
    *current = next;
    Ok(epoch_before)
}

enum EncoderRestartOutcome {
    Applied(u32),
    Recovered(u32),
    Unavailable,
}

async fn restart_and_confirm_keyframe(
    video: &Arc<Mutex<Child>>,
    config: &VideoEncoderConfig,
    requested_mbps: u32,
    previous_mbps: u32,
    source_ssrc: &Arc<AtomicU32>,
    source_ssrc_initialized: &Arc<AtomicBool>,
    source_epoch: &Arc<AtomicU64>,
    last_keyframe_epoch: &Arc<AtomicU64>,
    quarantined_ssrc: &Arc<AtomicU32>,
    quarantine_active: &Arc<AtomicBool>,
    shutting_down: &Arc<AtomicBool>,
) -> EncoderRestartOutcome {
    let requested_at = Instant::now();
    let first_epoch = start_encoder_profile(
        video,
        config,
        requested_mbps,
        source_ssrc,
        source_ssrc_initialized,
        source_epoch,
        quarantined_ssrc,
        quarantine_active,
        shutting_down,
    )
    .await;
    if let Some(epoch_before) = first_epoch {
        if wait_for_keyframe(
            source_epoch,
            last_keyframe_epoch,
            epoch_before,
            shutting_down,
        )
        .await
        {
            return EncoderRestartOutcome::Applied(requested_mbps);
        }
        eprintln!(
            "Session {}: {requested_mbps} Mbps encoder did not confirm IDR after {} ms; epoch_before={epoch_before}, source_epoch={}, keyframe_epoch={}, stopping={}",
            config.session_id,
            requested_at.elapsed().as_millis(),
            source_epoch.load(Ordering::Acquire),
            last_keyframe_epoch.load(Ordering::Acquire),
            shutting_down.load(Ordering::Acquire),
        );
    }
    if shutting_down.load(Ordering::Acquire) {
        return EncoderRestartOutcome::Unavailable;
    }

    let rollback_at = Instant::now();
    let rollback_epoch = start_encoder_profile(
        video,
        config,
        previous_mbps,
        source_ssrc,
        source_ssrc_initialized,
        source_epoch,
        quarantined_ssrc,
        quarantine_active,
        shutting_down,
    )
    .await;
    if let Some(epoch_before) = rollback_epoch {
        if wait_for_keyframe(
            source_epoch,
            last_keyframe_epoch,
            epoch_before,
            shutting_down,
        )
        .await
        {
            return EncoderRestartOutcome::Recovered(previous_mbps);
        }
        eprintln!(
            "Session {}: rollback at {previous_mbps} Mbps did not confirm IDR after {} ms; epoch_before={epoch_before}, source_epoch={}, keyframe_epoch={}, stopping={}",
            config.session_id,
            rollback_at.elapsed().as_millis(),
            source_epoch.load(Ordering::Acquire),
            last_keyframe_epoch.load(Ordering::Acquire),
            shutting_down.load(Ordering::Acquire),
        );
    }
    if shutting_down.load(Ordering::Acquire) {
        return EncoderRestartOutcome::Unavailable;
    }
    let video_to_stop = video.clone();
    let _ = tokio::task::spawn_blocking(move || stop_child(&mut lock_child(&video_to_stop))).await;
    EncoderRestartOutcome::Unavailable
}

async fn start_encoder_profile(
    video: &Arc<Mutex<Child>>,
    config: &VideoEncoderConfig,
    bitrate_mbps: u32,
    source_ssrc: &Arc<AtomicU32>,
    source_ssrc_initialized: &Arc<AtomicBool>,
    source_epoch: &Arc<AtomicU64>,
    quarantined_ssrc: &Arc<AtomicU32>,
    quarantine_active: &Arc<AtomicBool>,
    shutting_down: &Arc<AtomicBool>,
) -> Option<u64> {
    let video = video.clone();
    let config = config.clone();
    let source_ssrc = source_ssrc.clone();
    let source_ssrc_initialized = source_ssrc_initialized.clone();
    let source_epoch = source_epoch.clone();
    let quarantined_ssrc = quarantined_ssrc.clone();
    let quarantine_active = quarantine_active.clone();
    let shutting_down = shutting_down.clone();
    let log_id = config.session_id.clone();
    match tokio::task::spawn_blocking(move || {
        match restart_video_encoder(
            &video,
            &config,
            bitrate_mbps,
            &source_ssrc,
            &source_ssrc_initialized,
            &source_epoch,
            &quarantined_ssrc,
            &quarantine_active,
            &shutting_down,
        ) {
            Ok(epoch) => Some(epoch),
            Err(error) => {
                eprintln!(
                    "Session {}: {bitrate_mbps} Mbps encoder startup failed: {error:#}",
                    config.session_id
                );
                None
            }
        }
    })
    .await
    {
        Ok(epoch) => epoch,
        Err(error) => {
            eprintln!("Session {log_id}: {bitrate_mbps} Mbps encoder task failed: {error}");
            None
        }
    }
}

async fn wait_for_keyframe(
    source_epoch: &AtomicU64,
    last_keyframe_epoch: &AtomicU64,
    epoch_before: u64,
    shutting_down: &AtomicBool,
) -> bool {
    tokio::time::timeout(Duration::from_millis(2_500), async {
        loop {
            if shutting_down.load(Ordering::Acquire) {
                return false;
            }
            let epoch = source_epoch.load(Ordering::Acquire);
            if keyframe_epoch_ready(
                epoch,
                last_keyframe_epoch.load(Ordering::Acquire),
                epoch_before,
            ) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or(false)
}

fn keyframe_epoch_ready(source_epoch: u64, keyframe_epoch: u64, retired_epoch: u64) -> bool {
    source_epoch > retired_epoch && keyframe_epoch == source_epoch
}

async fn run_quality_controller(
    session_id: String,
    video: Arc<Mutex<Child>>,
    video_config: VideoEncoderConfig,
    encoder_bitrate_mbps: Arc<AtomicU32>,
    mut feedback: watch::Receiver<Option<StreamFeedback>>,
    mut stop: watch::Receiver<bool>,
    shutting_down: Arc<AtomicBool>,
    status: watch::Sender<StreamQualityStatus>,
    mut controller: QualityController,
    source_ssrc: Arc<AtomicU32>,
    source_ssrc_initialized: Arc<AtomicBool>,
    source_epoch: Arc<AtomicU64>,
    last_keyframe_epoch: Arc<AtomicU64>,
    quarantined_ssrc: Arc<AtomicU32>,
    quarantine_active: Arc<AtomicBool>,
) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut feedback_open = true;
    let initial_feedback = feedback.borrow_and_update().clone();
    let mut last_feedback_at = initial_feedback.as_ref().map(|_| Instant::now());
    let mut feedback_stale = false;
    let mut encoder_available = true;

    let initial = controller.observe(initial_feedback.as_ref(), Instant::now());
    if !handle_quality_action(
        &session_id,
        &video,
        &video_config,
        &encoder_bitrate_mbps,
        &shutting_down,
        &status,
        &mut controller,
        initial,
        &source_ssrc,
        &source_ssrc_initialized,
        &source_epoch,
        &last_keyframe_epoch,
        &quarantined_ssrc,
        &quarantine_active,
    )
    .await
    {
        return;
    }

    loop {
        tokio::select! {
            changed = feedback.changed(), if feedback_open => {
                match changed {
                    Ok(()) => {
                        let latest_feedback = feedback.borrow_and_update().clone();
                        last_feedback_at = latest_feedback.as_ref().map(|_| Instant::now());
                        feedback_stale = false;
                        let action = controller.observe(latest_feedback.as_ref(), Instant::now());
                        if !handle_quality_action(
                            &session_id,
                            &video,
                            &video_config,
                            &encoder_bitrate_mbps,
                            &shutting_down,
                            &status,
                            &mut controller,
                            action,
                            &source_ssrc,
                            &source_ssrc_initialized,
                            &source_epoch,
                            &last_keyframe_epoch,
                            &quarantined_ssrc,
                            &quarantine_active,
                        ).await {
                            return;
                        }
                    }
                    Err(_) => {
                        feedback_open = false;
                        last_feedback_at = None;
                        feedback_stale = true;
                        let action = controller.observe(None, Instant::now());
                        let _ = status.send(action.status);
                    }
                }
            }
            _ = tick.tick() => {
                if !feedback_stale && last_feedback_at.is_some_and(|at| at.elapsed() > Duration::from_secs(6)) {
                    feedback_stale = true;
                    let action = controller.observe(None, Instant::now());
                    let _ = status.send(action.status);
                }

                if encoder_available {
                    let exited = {
                        let mut child = lock_child(&video);
                        match child.try_wait() {
                            Ok(Some(code)) => Some(code.to_string()),
                            Ok(None) => None,
                            Err(_) => Some("status check failed".into()),
                        }
                    };
                    if let Some(exit) = exited {
                        eprintln!("Session {session_id}: FFmpeg video encoder exited ({exit}); restarting its current profile");
                        let current_mbps = encoder_bitrate_mbps.load(Ordering::Acquire);
                        let restarted = restart_and_confirm_keyframe(
                            &video,
                            &video_config,
                            current_mbps,
                            current_mbps,
                            &source_ssrc,
                            &source_ssrc_initialized,
                            &source_epoch,
                            &last_keyframe_epoch,
                            &quarantined_ssrc,
                            &quarantine_active,
                            &shutting_down,
                        ).await;
                        if shutting_down.load(Ordering::Acquire) {
                            return;
                        }
                        match restarted {
                            EncoderRestartOutcome::Applied(rate) => {
                                encoder_bitrate_mbps.store(rate, Ordering::Release);
                                eprintln!("Session {session_id}: FFmpeg video encoder recovered");
                            }
                            EncoderRestartOutcome::Recovered(active_mbps) => {
                                encoder_bitrate_mbps.store(active_mbps, Ordering::Release);
                                let next_status = controller.encoder_restart_failed(active_mbps);
                                let _ = status.send(next_status);
                                eprintln!("Session {session_id}: FFmpeg recovered at {active_mbps} Mbps; adaptive changes disabled");
                            }
                            EncoderRestartOutcome::Unavailable => {
                                encoder_available = false;
                                let next_status = controller.encoder_unavailable();
                                let _ = status.send(next_status);
                                eprintln!("Session {session_id}: FFmpeg video encoder unavailable after recovery");
                            }
                        }
                    }
                }
            }
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    return;
                }
            }
        }
        if shutting_down.load(Ordering::Acquire) {
            return;
        }
    }
}

async fn handle_quality_action(
    session_id: &str,
    video: &Arc<Mutex<Child>>,
    video_config: &VideoEncoderConfig,
    encoder_bitrate_mbps: &Arc<AtomicU32>,
    shutting_down: &Arc<AtomicBool>,
    status: &watch::Sender<StreamQualityStatus>,
    controller: &mut QualityController,
    action: crate::stream_quality::QualityAction,
    source_ssrc: &Arc<AtomicU32>,
    source_ssrc_initialized: &Arc<AtomicBool>,
    source_epoch: &Arc<AtomicU64>,
    last_keyframe_epoch: &Arc<AtomicU64>,
    quarantined_ssrc: &Arc<AtomicU32>,
    quarantine_active: &Arc<AtomicBool>,
) -> bool {
    let Some(requested_mbps) = action.bitrate_change else {
        let _ = status.send(action.status);
        return !shutting_down.load(Ordering::Acquire);
    };

    let previous_mbps = encoder_bitrate_mbps.load(Ordering::Acquire);
    let restarted = restart_and_confirm_keyframe(
        video,
        video_config,
        requested_mbps,
        previous_mbps,
        source_ssrc,
        source_ssrc_initialized,
        source_epoch,
        last_keyframe_epoch,
        quarantined_ssrc,
        quarantine_active,
        shutting_down,
    )
    .await;
    if shutting_down.load(Ordering::Acquire) {
        return false;
    }
    match restarted {
        EncoderRestartOutcome::Applied(rate) => {
            encoder_bitrate_mbps.store(rate, Ordering::Release);
            let _ = status.send(action.status);
        }
        EncoderRestartOutcome::Recovered(active_mbps) => {
            encoder_bitrate_mbps.store(active_mbps, Ordering::Release);
            let next_status = controller.encoder_restart_failed(active_mbps);
            let _ = status.send(next_status);
            eprintln!("Session {session_id}: adaptive bitrate restart failed; resumed at {active_mbps} Mbps and disabled further adaptation");
        }
        EncoderRestartOutcome::Unavailable => {
            let next_status = controller.encoder_unavailable();
            let _ = status.send(next_status);
            eprintln!("Session {session_id}: adaptive bitrate restart failed; no encoder delivered a keyframe");
            return false;
        }
    }
    true
}

async fn forward_rtp(
    socket: UdpSocket,
    track: Arc<TrackLocalStaticRTP>,
    mut stop: watch::Receiver<bool>,
    count: Arc<AtomicU64>,
    tracking: Option<RtpTracking>,
) {
    let mut buf = [0u8; 2048];
    let mut continuity = RtpContinuity::default();
    let mut keyframes = H264KeyframeTracker::default();
    loop {
        tokio::select! {
            _ = stop.changed() => break,
            read = socket.recv_from(&mut buf) => {
                match read {
                    Ok((len, from)) if from.ip().is_loopback() => {
                        let mut packet_bytes = &buf[..len];
                        match Packet::unmarshal(&mut packet_bytes) {
                            Ok(mut packet) => {
                                if let Some(tracking) = &tracking {
                                    let incoming_ssrc = packet.header.ssrc;
                                    if tracking.quarantine_active.load(Ordering::Acquire) {
                                        let retired_ssrc = tracking.quarantined_ssrc.load(Ordering::Acquire);
                                        if incoming_ssrc == retired_ssrc {
                                            continue;
                                        }
                                    }
                                    let complete_idr = keyframes.observe(
                                        incoming_ssrc,
                                        packet.header.timestamp,
                                        &packet.payload,
                                        packet.header.marker,
                                    );
                                    let epoch_changed = continuity.normalize(
                                        &mut packet.header.ssrc,
                                        &mut packet.header.sequence_number,
                                        &mut packet.header.timestamp,
                                        Instant::now(),
                                    );
                                    if epoch_changed {
                                        tracking.source_ssrc.store(incoming_ssrc, Ordering::Release);
                                        tracking.source_ssrc_initialized.store(true, Ordering::Release);
                                        tracking.source_epoch.fetch_add(1, Ordering::AcqRel);
                                    }
                                    let current_epoch = tracking.source_epoch.load(Ordering::Acquire);
                                    if complete_idr {
                                        tracking.last_keyframe_epoch.store(current_epoch, Ordering::Release);
                                    }
                                }
                                count.fetch_add(1, Ordering::Relaxed);
                                let _ = track.write_rtp(&packet).await;
                            }
                            Err(error) => eprintln!("Bad local RTP packet: {error}"),
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        eprintln!("Local RTP receiver stopped: {error}");
                        break;
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct RtpContinuity {
    source_ssrc: Option<u32>,
    output_ssrc: Option<u32>,
    epoch_source_timestamp: u32,
    epoch_output_timestamp: u32,
    epoch_source_sequence: u16,
    epoch_output_sequence: u16,
    last_output_sequence: Option<u16>,
    last_output_timestamp: Option<u32>,
    last_packet_at: Option<Instant>,
}

impl RtpContinuity {
    fn normalize(
        &mut self,
        ssrc: &mut u32,
        sequence_number: &mut u16,
        timestamp: &mut u32,
        now: Instant,
    ) -> bool {
        let source_ssrc = *ssrc;
        let source_timestamp = *timestamp;
        let source_sequence = *sequence_number;
        let epoch_changed = match self.source_ssrc {
            None => {
                self.source_ssrc = Some(source_ssrc);
                self.output_ssrc = Some(source_ssrc);
                self.epoch_source_timestamp = source_timestamp;
                self.epoch_output_timestamp = source_timestamp;
                self.epoch_source_sequence = source_sequence;
                self.epoch_output_sequence = source_sequence;
                true
            }
            Some(previous) if previous != source_ssrc => {
                let gap = self
                    .last_packet_at
                    .map(|previous| now.saturating_duration_since(previous))
                    .unwrap_or_default();
                let gap_ticks = (gap.as_secs_f64() * 90_000.0)
                    .round()
                    .clamp(1.0, u32::MAX as f64) as u32;
                let next_timestamp = self
                    .last_output_timestamp
                    .unwrap_or_default()
                    .wrapping_add(gap_ticks);
                let next_sequence = self
                    .last_output_sequence
                    .map_or(source_sequence, |last| last.wrapping_add(1));
                self.source_ssrc = Some(source_ssrc);
                self.epoch_source_timestamp = source_timestamp;
                self.epoch_output_timestamp = next_timestamp;
                self.epoch_source_sequence = source_sequence;
                self.epoch_output_sequence = next_sequence;
                true
            }
            Some(_) => false,
        };

        let output_timestamp = self
            .epoch_output_timestamp
            .wrapping_add(source_timestamp.wrapping_sub(self.epoch_source_timestamp));
        let output_sequence = self
            .epoch_output_sequence
            .wrapping_add(source_sequence.wrapping_sub(self.epoch_source_sequence));
        *sequence_number = output_sequence;
        self.last_output_sequence = Some(output_sequence);
        *timestamp = output_timestamp;
        *ssrc = self.output_ssrc.unwrap_or(source_ssrc);
        self.last_output_timestamp = Some(output_timestamp);
        self.last_packet_at = Some(now);
        epoch_changed
    }
}

#[derive(Default)]
struct H264KeyframeTracker {
    source_ssrc: Option<u32>,
    timestamp: Option<u32>,
    idr_seen: bool,
}

impl H264KeyframeTracker {
    fn observe(&mut self, source_ssrc: u32, timestamp: u32, payload: &[u8], marker: bool) -> bool {
        if self.source_ssrc != Some(source_ssrc) || self.timestamp != Some(timestamp) {
            self.source_ssrc = Some(source_ssrc);
            self.timestamp = Some(timestamp);
            self.idr_seen = false;
        }
        self.idr_seen |= h264_payload_has_idr(payload);
        let complete_idr = marker && self.idr_seen;
        if marker {
            self.idr_seen = false;
            self.timestamp = None;
        }
        complete_idr
    }
}

fn h264_payload_has_idr(payload: &[u8]) -> bool {
    let Some(first) = payload.first() else {
        return false;
    };
    match first & 0x1f {
        5 => true,
        24 => {
            let mut offset = 1;
            while offset + 2 <= payload.len() {
                let length = u16::from_be_bytes([payload[offset], payload[offset + 1]]) as usize;
                offset += 2;
                if length == 0 || offset + length > payload.len() {
                    return false;
                }
                if payload[offset] & 0x1f == 5 {
                    return true;
                }
                offset += length;
            }
            false
        }
        28 => payload
            .get(1)
            .is_some_and(|fu_header| fu_header & 0x1f == 5),
        _ => false,
    }
}

#[cfg(test)]
mod rtp_continuity_tests {
    use super::{allocate_encoder_ssrc, keyframe_epoch_ready, H264KeyframeTracker, RtpContinuity};
    use std::sync::atomic::AtomicU32;
    use std::time::{Duration, Instant};

    #[test]
    fn source_timestamp_wrap_and_same_frame_packets_are_preserved() {
        let start = Instant::now();
        let mut normalizer = RtpContinuity::default();
        let mut ssrc = 7;
        let mut sequence = 65_534;
        let mut timestamp = u32::MAX - 15;
        normalizer.normalize(&mut ssrc, &mut sequence, &mut timestamp, start);
        assert_eq!((ssrc, sequence, timestamp), (7, 65_534, u32::MAX - 15));

        let mut ssrc = 7;
        let mut sequence = 65_535;
        let mut timestamp = 0x10;
        normalizer.normalize(
            &mut ssrc,
            &mut sequence,
            &mut timestamp,
            start + Duration::from_millis(1),
        );
        assert_eq!((sequence, timestamp), (65_535, 0x10));

        let mut ssrc = 7;
        let mut sequence = 0;
        let mut timestamp = 0x10;
        normalizer.normalize(
            &mut ssrc,
            &mut sequence,
            &mut timestamp,
            start + Duration::from_millis(2),
        );
        assert_eq!((sequence, timestamp), (0, 0x10));
    }

    #[test]
    fn missing_local_packet_keeps_its_sequence_gap_visible() {
        let start = Instant::now();
        let mut normalizer = RtpContinuity::default();
        let mut ssrc = 7;
        let mut sequence = 10;
        let mut timestamp = 1_000;
        normalizer.normalize(&mut ssrc, &mut sequence, &mut timestamp, start);
        assert_eq!(sequence, 10);

        let mut ssrc = 7;
        let mut sequence = 12;
        let mut timestamp = 1_000;
        normalizer.normalize(
            &mut ssrc,
            &mut sequence,
            &mut timestamp,
            start + Duration::from_millis(1),
        );
        assert_eq!(sequence, 12, "the missing sequence 11 must remain visible");
    }

    #[test]
    fn encoder_restart_keeps_ssrc_sequence_and_wall_clock_timestamp_continuity() {
        let start = Instant::now();
        let mut normalizer = RtpContinuity::default();
        let mut ssrc = 100;
        let mut sequence = 400;
        let mut timestamp = 1_000;
        normalizer.normalize(&mut ssrc, &mut sequence, &mut timestamp, start);
        assert_eq!((ssrc, sequence, timestamp), (100, 400, 1_000));

        let mut new_ssrc = 200;
        let mut restarted_sequence = 5;
        let mut restarted_timestamp = 15;
        normalizer.normalize(
            &mut new_ssrc,
            &mut restarted_sequence,
            &mut restarted_timestamp,
            start + Duration::from_secs(1),
        );
        assert_eq!(new_ssrc, 100);
        assert_eq!(restarted_sequence, 401);
        assert_eq!(restarted_timestamp, 91_000);

        let mut new_ssrc = 200;
        let mut restarted_sequence = 7;
        let mut restarted_timestamp = 915;
        normalizer.normalize(
            &mut new_ssrc,
            &mut restarted_sequence,
            &mut restarted_timestamp,
            start + Duration::from_secs(1) + Duration::from_millis(16),
        );
        assert_eq!(new_ssrc, 100);
        assert_eq!(restarted_sequence, 403);
        assert_eq!(restarted_timestamp, 91_900);
    }

    #[test]
    fn restarted_stream_is_ready_only_after_a_complete_idr_frame() {
        let mut tracker = H264KeyframeTracker::default();
        assert!(!tracker.observe(200, 15, &[0x7c, 0x85, 0xaa], false));
        assert!(tracker.observe(200, 15, &[0x7c, 0x45, 0xbb], true));
        assert!(!tracker.observe(200, 30, &[0x7c, 0x81, 0xcc], false));
        assert!(!tracker.observe(200, 30, &[0x7c, 0x41, 0xdd], true));
    }

    #[test]
    fn encoder_source_ids_differ_across_restart_and_rollback_even_at_wrap() {
        let counter = AtomicU32::new(u32::MAX);
        let original = allocate_encoder_ssrc(&counter);
        let requested = allocate_encoder_ssrc(&counter);
        let rollback = allocate_encoder_ssrc(&counter);
        assert_ne!(
            requested, original,
            "new packets must not match the quarantined source"
        );
        assert_ne!(rollback, requested);
        assert_ne!(rollback, original);
        assert_ne!(requested, 0);
        assert_ne!(rollback, 0);
        let mut continuity = RtpContinuity::default();
        let mut source = original;
        let mut sequence = 10;
        let mut timestamp = 100;
        let now = Instant::now();
        assert!(continuity.normalize(&mut source, &mut sequence, &mut timestamp, now));
        source = requested;
        assert!(continuity.normalize(&mut source, &mut sequence, &mut timestamp, now));
        source = rollback;
        assert!(continuity.normalize(&mut source, &mut sequence, &mut timestamp, now));
        assert_eq!(source, original, "browser-facing SSRC remains stable");
    }

    #[test]
    fn keyframe_confirmation_rejects_old_epoch_and_incomplete_new_source() {
        assert!(!keyframe_epoch_ready(1, 1, 1));
        assert!(!keyframe_epoch_ready(2, 1, 1));
        assert!(keyframe_epoch_ready(2, 2, 1));
        assert!(!keyframe_epoch_ready(3, 2, 2));
    }
}
