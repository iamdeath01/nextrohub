use crate::audio::AudioCapture;
use crate::game::window_belongs_to;
use anyhow::{bail, Context, Result};
use std::io::{BufRead, BufReader};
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

    pub fn relay_limits(self) -> (u32, u32, u32, u32) {
        match self {
            // Relay media fragments end at keyframes so a slow receiver can
            // skip whole decodable units and resume without corrupting H.264.
            Self::Phone => (960, 540, 2, 12),
            Self::Pc => (1280, 720, 5, 12),
        }
    }

    pub fn h264_fmtp(self) -> String {
        let level = if self == Self::Phone { "20" } else { "2a" };
        format!("level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42c0{level}")
    }
}

pub struct Media {
    session_id: String,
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
        let scale_filter = format!(
            "hwdownload,format=bgra,scale=w='min({max_width},iw)':h='min({max_height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,format=yuv420p"
        );
        let bitrate = format!("{bitrate_mbps}M");
        let vbv_buffer = format!("{}k", bitrate_mbps * 100);
        let gop = gop.to_string();

        // Capture only the validated game HWND. gfxcapture uses Windows
        // Graphics Capture and can see modern DirectX surfaces that gdigrab
        // misses; never capture a monitor or the desktop.
        let video_url = format!("rtp://127.0.0.1:{video_port}?pkt_size=1200");
        let mut video = Command::new(&ffmpeg)
            .args([
                "-hide_banner", "-loglevel", "warning", "-nostdin", "-f", "lavfi", "-i",
                &format!("gfxcapture=hwnd={hwnd}:capture_cursor=0:capture_border=0:display_border=0:resize_mode=scale_aspect:max_framerate=60"),
                "-vf", &scale_filter,
                "-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ull",
                "-profile:v", "baseline", "-level:v", level, "-rc", "cbr",
                "-b:v", &bitrate, "-maxrate", &bitrate, "-bufsize", &vbv_buffer,
                "-g", &gop, "-bf", "0", "-rc-lookahead", "0", "-zerolatency", "1", "-forced-idr", "1",
                "-bsf:v", "dump_extra=freq=keyframe", "-an", "-f", "rtp", &video_url,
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

#[cfg(test)]
mod profile_tests {
    use super::StreamProfile;

    #[test]
    fn phone_profile_uses_the_lower_bandwidth_stream() {
        assert_eq!(
            StreamProfile::Phone.webrtc_limits(),
            (1280, 720, 5, 60, "3.2")
        );
        assert_eq!(StreamProfile::Phone.relay_limits(), (960, 540, 2, 12));
    }

    #[test]
    fn pc_profile_keeps_the_full_resolution_stream() {
        assert_eq!(
            StreamProfile::Pc.webrtc_limits(),
            (1920, 1080, 10, 60, "4.2")
        );
        assert_eq!(StreamProfile::Pc.relay_limits(), (1280, 720, 5, 12));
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
