use crate::audio::AudioCapture;
use crate::game::window_belongs_to;
use anyhow::{bail, Context, Result};
use std::io::{BufRead, BufReader};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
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
    capture_client_size: (i32, i32),
    capture_canvas: (u32, u32),
    started_at: Instant,
    stopped: bool,
    video: Child,
    audio: Child,
    capture: AudioCapture,
    stop: watch::Sender<bool>,
    forwarding: Vec<JoinHandle<()>>,
    video_packets: Arc<AtomicU64>,
    audio_packets: Arc<AtomicU64>,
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
        let video_socket = UdpSocket::bind("127.0.0.1:0").await?;
        let audio_socket = UdpSocket::bind("127.0.0.1:0").await?;
        let video_port = video_socket.local_addr()?.port();
        let audio_port = audio_socket.local_addr()?.port();
        let (stop, _) = watch::channel(false);
        let video_packets = Arc::new(AtomicU64::new(0));
        let audio_packets = Arc::new(AtomicU64::new(0));
        let video_task = tokio::spawn(forward_rtp(
            video_socket,
            video_track,
            stop.subscribe(),
            video_packets.clone(),
        ));
        let audio_task = tokio::spawn(forward_rtp(
            audio_socket,
            audio_track,
            stop.subscribe(),
            audio_packets.clone(),
        ));
        let ffmpeg = ffmpeg_executable();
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
        let bitrate = format!("{bitrate_mbps}M");
        let vbv_buffer = format!(
            "{}k",
            one_frame_vbv_buffer_kbits(bitrate_mbps, max_framerate)
        );
        let gop = gop.to_string();

        // Capture only the validated game HWND. gfxcapture uses Windows
        // Graphics Capture and can see modern DirectX surfaces that gdigrab
        // misses; never capture a monitor or the desktop.
        let video_url = format!("rtp://127.0.0.1:{video_port}?pkt_size=1200");
        let mut video = Command::new(&ffmpeg)
            .creation_flags(0x08000000) // CREATE_NO_WINDOW: capture runs in the background.
            .args([
                "-hide_banner",
                "-loglevel",
                "warning",
                "-nostdin",
            ])
            .args(gpu_window_capture_args(&capture_filter))
            .args([
                "-map", "[p2play_video]",
                // Send fresh captured frames with their original timing rather
                // than generating a backlog of duplicate frames after a stall.
                "-fps_mode:v",
                "vfr",
                "-c:v",
                "h264_nvenc",
                "-preset",
                "p3",
                "-tune",
                "ull",
                "-profile:v",
                "baseline",
                "-level:v",
                level,
                "-rc",
                "cbr",
                "-b:v",
                &bitrate,
                "-maxrate",
                &bitrate,
                "-bufsize",
                &vbv_buffer,
                "-g",
                &gop,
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
                &video_url,
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .with_context(|| format!("Could not start FFmpeg at {}", ffmpeg.display()))?;
        if let Some(stderr) = video.stderr.take() {
            let log_id = session_id.to_owned();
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

        let audio_url = format!("rtp://127.0.0.1:{audio_port}?pkt_size=1200");
        let audio_result = Command::new(&ffmpeg)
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
                let _ = video.kill();
                let _ = video.wait();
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
                let _ = video.kill();
                let _ = video.wait();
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
                let _ = video.kill();
                let _ = video.wait();
                let _ = audio.kill();
                let _ = audio.wait();
                return Err(error);
            }
        };
        let mut media = Self {
            session_id: session_id.to_owned(),
            capture_client_size: client_size,
            capture_canvas: (capture_width, capture_height),
            started_at: Instant::now(),
            stopped: false,
            video,
            audio,
            capture,
            stop,
            forwarding: vec![video_task, audio_task],
            video_packets,
            audio_packets,
        };
        tokio::time::sleep(std::time::Duration::from_millis(750)).await;
        if let Some(status) = media.video.try_wait()? {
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
        let _ = self.stop.send(true);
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
        let _ = self.video.kill();
        let _ = self.audio.kill();
        let _ = self.video.wait();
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

async fn forward_rtp(
    socket: UdpSocket,
    track: Arc<TrackLocalStaticRTP>,
    mut stop: watch::Receiver<bool>,
    count: Arc<AtomicU64>,
) {
    let mut buf = [0u8; 2048];
    loop {
        tokio::select! {
            _ = stop.changed() => break,
            read = socket.recv_from(&mut buf) => {
                match read {
                    Ok((len, from)) if from.ip().is_loopback() => {
                        let mut packet_bytes = &buf[..len];
                        match Packet::unmarshal(&mut packet_bytes) {
                            Ok(packet) => {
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
