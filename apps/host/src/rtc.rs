use crate::input::{InputEvent, InputQueueResult, InputWorker};
use crate::media::{current_client_size, fit_capture_canvas, Media, StreamProfile};
use crate::stream_quality::{StreamFeedback, StreamQualityStatus};
use crate::window_target::GameWindowTarget;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264, MIME_TYPE_OPUS};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
use webrtc::ice::url::{ProtoType, SchemeType};
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp_transceiver::rtp_codec::{
    RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType,
};
use webrtc::rtp_transceiver::RTCPFeedback;
use webrtc::track::track_local::track_local_static_rtp::TrackLocalStaticRTP;
use webrtc::track::track_local::TrackLocal;
use windows_sys::Win32::Foundation::HWND;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Envelope {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub payload: Value,
}

impl Envelope {
    pub fn new(kind: &str, session_id: &str, payload: Value) -> Self {
        Self {
            kind: kind.into(),
            session_id: Some(session_id.into()),
            payload,
        }
    }
    pub fn status(session_id: &str, status: &str) -> Self {
        Self::new("status", session_id, json!({"status": status}))
    }
    pub fn stop(session_id: &str, reason: &str) -> Self {
        Self::new("stop", session_id, json!({"reason": reason}))
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct IceServer {
    pub urls: Vec<String>,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub credential: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct HostIceNormalizationStats {
    source_servers: usize,
    host_servers: usize,
    source_urls: usize,
    kept_urls: usize,
    dropped_urls: usize,
    dropped_empty_servers: usize,
}

fn host_supports_ice_url(raw_url: &str) -> bool {
    let Ok(url) = webrtc::ice::url::Url::parse_url(raw_url) else {
        return false;
    };
    url.proto == ProtoType::Udp && matches!(url.scheme, SchemeType::Stun | SchemeType::Turn)
}

fn normalize_host_ice_servers(
    ice_servers: &[IceServer],
) -> (Vec<RTCIceServer>, HostIceNormalizationStats) {
    let mut stats = HostIceNormalizationStats {
        source_servers: ice_servers.len(),
        ..Default::default()
    };
    let mut normalized = Vec::with_capacity(ice_servers.len());
    for server in ice_servers {
        stats.source_urls += server.urls.len();
        let urls = server
            .urls
            .iter()
            .filter_map(|url| {
                if host_supports_ice_url(url) {
                    stats.kept_urls += 1;
                    Some(url.clone())
                } else {
                    stats.dropped_urls += 1;
                    None
                }
            })
            .collect::<Vec<_>>();
        if urls.is_empty() {
            stats.dropped_empty_servers += 1;
            continue;
        }
        normalized.push(RTCIceServer {
            urls,
            username: server.username.clone(),
            credential: server.credential.clone(),
        });
    }
    stats.host_servers = normalized.len();
    (normalized, stats)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CaptureSurfaceSignature {
    hwnd_id: usize,
    output_canvas: (u32, u32),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CaptureSurfaceChange {
    SameWindowGeometry,
    WindowReplacement,
    Missing,
}

fn capture_surface_signature(
    hwnd_id: usize,
    client_size: (i32, i32),
    profile: StreamProfile,
) -> Option<CaptureSurfaceSignature> {
    if hwnd_id == 0 {
        return None;
    }
    // Keep these aligned with the negotiated H.264 ceilings in media.rs.
    let (max_width, max_height) = match profile {
        StreamProfile::Phone => (1280, 720),
        StreamProfile::Pc => (1920, 1080),
    };
    let output_canvas =
        fit_capture_canvas(client_size.0, client_size.1, max_width, max_height).ok()?;
    Some(CaptureSurfaceSignature {
        hwnd_id,
        output_canvas,
    })
}

fn capture_surface_change(
    initial: CaptureSurfaceSignature,
    observed_hwnd_id: Option<usize>,
    observed: Option<CaptureSurfaceSignature>,
) -> Option<CaptureSurfaceChange> {
    let observed_hwnd_id = observed_hwnd_id.or_else(|| observed.map(|surface| surface.hwnd_id));
    if let Some(hwnd_id) = observed_hwnd_id {
        if hwnd_id != initial.hwnd_id {
            return Some(CaptureSurfaceChange::WindowReplacement);
        }
    }
    match observed {
        Some(observed) if observed == initial => None,
        Some(_) => Some(CaptureSurfaceChange::SameWindowGeometry),
        None => Some(CaptureSurfaceChange::Missing),
    }
}

fn capture_surface_recovery_grace(
    change: CaptureSurfaceChange,
    capture_elapsed: Duration,
) -> Duration {
    match change {
        CaptureSurfaceChange::SameWindowGeometry if capture_elapsed < Duration::from_secs(30) => {
            Duration::from_secs(12)
        }
        CaptureSurfaceChange::SameWindowGeometry | CaptureSurfaceChange::Missing => {
            Duration::from_secs(5)
        }
        CaptureSurfaceChange::WindowReplacement => Duration::from_secs(1),
    }
}

fn capture_surface_description(
    hwnd_id: Option<usize>,
    client_size: Option<(i32, i32)>,
    signature: Option<CaptureSurfaceSignature>,
) -> String {
    let hwnd = hwnd_id.map_or_else(|| "unavailable".into(), |id| format!("0x{id:x}"));
    let client = client_size.map_or_else(
        || "unavailable".into(),
        |(width, height)| format!("{width}x{height}"),
    );
    let canvas = signature.map_or_else(
        || "unavailable".into(),
        |surface| format!("{}x{}", surface.output_canvas.0, surface.output_canvas.1),
    );
    format!("HWND {hwnd}, client {client}, canvas {canvas}")
}

#[cfg(test)]
mod host_ice_normalization_tests {
    use super::{
        host_supports_ice_url, normalize_host_ice_servers, HostIceNormalizationStats, IceServer,
    };

    #[test]
    fn mixed_server_urls_keep_stun_and_udp_turn_and_preserve_credentials() {
        let (normalized, stats) = normalize_host_ice_servers(&[
            IceServer {
                urls: vec![
                    "stun:stun.example.test:3478".into(),
                    "turn:relay.example.test:80".into(),
                    "turn:relay.example.test:80?transport=udp".into(),
                    "turn:relay.example.test:80?transport=tcp".into(),
                    "turns:relay.example.test:443?transport=tcp".into(),
                    "stuns:stun.example.test:5349".into(),
                    "turn:relay.example.test:80?transport=sctp".into(),
                ],
                username: "test-user".into(),
                credential: "test-only-secret".into(),
            },
            IceServer {
                urls: vec!["turn:relay.example.test:80?transport=tcp".into()],
                username: "unused-user".into(),
                credential: "unused-secret".into(),
            },
        ]);

        assert_eq!(
            stats,
            HostIceNormalizationStats {
                source_servers: 2,
                host_servers: 1,
                source_urls: 8,
                kept_urls: 3,
                dropped_urls: 5,
                dropped_empty_servers: 1,
            }
        );
        assert_eq!(normalized.len(), 1);
        assert_eq!(
            normalized[0].urls,
            [
                "stun:stun.example.test:3478",
                "turn:relay.example.test:80",
                "turn:relay.example.test:80?transport=udp",
            ]
        );
        assert_eq!(normalized[0].username, "test-user");
        assert_eq!(normalized[0].credential, "test-only-secret");
    }

    #[test]
    fn omitted_turn_transport_defaults_to_udp_and_invalid_only_entries_are_dropped() {
        assert!(host_supports_ice_url("turn:relay.example.test:80"));
        assert!(host_supports_ice_url(
            "turn:relay.example.test:80?transport=udp"
        ));
        assert!(!host_supports_ice_url(
            "turn:relay.example.test:80?transport=tcp"
        ));
        assert!(!host_supports_ice_url("turns:relay.example.test:443"));
        assert!(!host_supports_ice_url("not-an-ice-url"));

        let (normalized, stats) = normalize_host_ice_servers(&[IceServer {
            urls: vec![
                "turns:relay.example.test:443".into(),
                "turn:relay.example.test:80?transport=bogus".into(),
            ],
            username: "test-user".into(),
            credential: "test-only-secret".into(),
        }]);
        assert!(normalized.is_empty());
        assert_eq!(stats.dropped_urls, 2);
        assert_eq!(stats.dropped_empty_servers, 1);
    }
}

#[cfg(test)]
mod capture_surface_tests {
    use super::{
        capture_surface_change, capture_surface_recovery_grace, capture_surface_signature,
        CaptureSurfaceChange, CaptureSurfaceSignature,
    };
    use crate::media::StreamProfile;
    use std::time::Duration;

    #[test]
    fn re9_same_aspect_resize_keeps_the_same_pc_capture_canvas() {
        let initial = capture_surface_signature(100, (1920, 1080), StreamProfile::Pc).unwrap();
        let resized = capture_surface_signature(100, (2560, 1440), StreamProfile::Pc);

        assert_eq!(initial.output_canvas, (1920, 1080));
        assert_eq!(resized.unwrap().output_canvas, initial.output_canvas);
        assert!(capture_surface_change(initial, Some(100), resized).is_none());
    }

    #[test]
    fn pragmata_aspect_change_alters_the_phone_capture_canvas() {
        let initial = capture_surface_signature(200, (1920, 1080), StreamProfile::Phone).unwrap();
        let ultrawide = capture_surface_signature(200, (2560, 1080), StreamProfile::Phone);

        assert_eq!(initial.output_canvas, (1280, 720));
        assert_eq!(ultrawide.unwrap().output_canvas, (1280, 540));
        assert!(capture_surface_change(initial, Some(200), ultrawide).is_some());
    }

    #[test]
    fn missing_invalid_or_replaced_capture_surface_requires_recovery() {
        let initial = capture_surface_signature(300, (1920, 1080), StreamProfile::Pc).unwrap();

        assert!(capture_surface_change(initial, Some(300), None).is_some());
        assert!(capture_surface_signature(0, (1920, 1080), StreamProfile::Pc).is_none());
        assert!(capture_surface_signature(300, (0, 1080), StreamProfile::Pc).is_none());
        assert!(capture_surface_signature(300, (-1, 1080), StreamProfile::Pc).is_none());

        let replacement = capture_surface_signature(301, (1920, 1080), StreamProfile::Pc);
        assert_eq!(replacement.unwrap().output_canvas, initial.output_canvas);
        assert!(capture_surface_change(initial, Some(301), replacement).is_some());
    }

    #[test]
    fn startup_same_window_geometry_change_gets_bounded_grace() {
        let initial = capture_surface_signature(400, (1920, 1080), StreamProfile::Phone).unwrap();
        let startup = capture_surface_signature(400, (2880, 1800), StreamProfile::Phone).unwrap();

        assert_eq!(initial.output_canvas, (1280, 720));
        assert_eq!(startup.output_canvas, (1152, 720));
        assert_eq!(
            capture_surface_change(initial, Some(400), Some(startup)),
            Some(CaptureSurfaceChange::SameWindowGeometry)
        );
        assert_eq!(
            capture_surface_recovery_grace(
                CaptureSurfaceChange::SameWindowGeometry,
                Duration::from_secs(29),
            ),
            Duration::from_secs(12)
        );
    }

    #[test]
    fn mature_same_window_geometry_change_gets_five_second_grace() {
        assert_eq!(
            capture_surface_recovery_grace(
                CaptureSurfaceChange::SameWindowGeometry,
                Duration::from_secs(30),
            ),
            Duration::from_secs(5)
        );
    }

    #[test]
    fn replaced_and_missing_surfaces_keep_short_safe_fallbacks() {
        let initial = CaptureSurfaceSignature {
            hwnd_id: 500,
            output_canvas: (1920, 1080),
        };
        let replacement = CaptureSurfaceSignature {
            hwnd_id: 501,
            output_canvas: initial.output_canvas,
        };

        assert_eq!(
            capture_surface_change(initial, Some(501), Some(replacement)),
            Some(CaptureSurfaceChange::WindowReplacement)
        );
        assert_eq!(
            capture_surface_recovery_grace(
                CaptureSurfaceChange::WindowReplacement,
                Duration::from_secs(1),
            ),
            Duration::from_secs(1)
        );
        assert_eq!(
            capture_surface_change(initial, None, None),
            Some(CaptureSurfaceChange::Missing)
        );
        assert_eq!(
            capture_surface_recovery_grace(CaptureSurfaceChange::Missing, Duration::from_secs(1),),
            Duration::from_secs(5)
        );
    }
}

pub struct RtcSession {
    peer: Arc<RTCPeerConnection>,
    media: Media,
    _input: InputWorker,
    capture_watch: tokio::task::JoinHandle<()>,
    quality_watch: tokio::task::JoinHandle<()>,
}

impl RtcSession {
    pub async fn answer(
        session_id: &str,
        offer_sdp: String,
        ice_servers: &[IceServer],
        pid: u32,
        hwnd: HWND,
        profile: StreamProfile,
        outgoing: mpsc::UnboundedSender<Envelope>,
        session_stop: mpsc::UnboundedSender<String>,
        include_loopback: bool,
    ) -> Result<(Self, String)> {
        let answer_started = Instant::now();
        log_answer_timing(session_id, "answer_start", answer_started);
        if offer_sdp.len() > 256_000 {
            bail!("Offer SDP too large");
        }
        let mut engine = MediaEngine::default();
        let video_codec = RTCRtpCodecCapability {
            mime_type: MIME_TYPE_H264.into(),
            clock_rate: 90_000,
            sdp_fmtp_line: profile.h264_fmtp(),
            rtcp_feedback: vec![
                RTCPFeedback {
                    typ: "nack".into(),
                    parameter: "".into(),
                },
                RTCPFeedback {
                    typ: "nack".into(),
                    parameter: "pli".into(),
                },
            ],
            ..Default::default()
        };
        let audio_codec = RTCRtpCodecCapability {
            mime_type: MIME_TYPE_OPUS.into(),
            clock_rate: 48_000,
            channels: 2,
            sdp_fmtp_line: "minptime=10;useinbandfec=1".into(),
            ..Default::default()
        };
        // Negotiate only formats that this encoder actually produces.
        engine.register_codec(
            RTCRtpCodecParameters {
                capability: video_codec.clone(),
                payload_type: 125,
                ..Default::default()
            },
            RTPCodecType::Video,
        )?;
        engine.register_codec(
            RTCRtpCodecParameters {
                capability: audio_codec.clone(),
                payload_type: 111,
                ..Default::default()
            },
            RTPCodecType::Audio,
        )?;
        let registry = register_default_interceptors(Registry::new(), &mut engine)?;
        let mut settings = SettingEngine::default();
        settings.set_include_loopback_candidate(include_loopback);
        let api = APIBuilder::new()
            .with_media_engine(engine)
            .with_setting_engine(settings)
            .with_interceptor_registry(registry)
            .build();
        let (servers, ice_normalization) = normalize_host_ice_servers(ice_servers);
        let peer = Arc::new(
            api.new_peer_connection(RTCConfiguration {
                ice_servers: servers,
                ..Default::default()
            })
            .await?,
        );
        eprintln!(
            "WebRTC {session_id}: host ICE URLs normalized; source servers={}, host servers={}, URLs kept={}, URLs dropped={}, empty servers dropped={}",
            ice_normalization.source_servers,
            ice_normalization.host_servers,
            ice_normalization.kept_urls,
            ice_normalization.dropped_urls,
            ice_normalization.dropped_empty_servers
        );

        let video_track = Arc::new(TrackLocalStaticRTP::new(
            video_codec,
            "game-video".into(),
            "p2play-game".into(),
        ));
        let audio_track = Arc::new(TrackLocalStaticRTP::new(
            audio_codec,
            "game-audio".into(),
            "p2play-game".into(),
        ));
        let mut diagnostic_transport = None;
        for track in [
            video_track.clone() as Arc<dyn TrackLocal + Send + Sync>,
            audio_track.clone() as Arc<dyn TrackLocal + Send + Sync>,
        ] {
            let sender = peer.add_track(track).await?;
            // Read the transport state without replacing its internal state
            // callback, which the peer uses to complete its own lifecycle.
            if diagnostic_transport.is_none() {
                diagnostic_transport = Some(sender.transport());
            }
            tokio::spawn(async move {
                let mut buffer = vec![0u8; 1500];
                while sender.read(&mut buffer).await.is_ok() {}
            });
        }

        let target = GameWindowTarget::new(pid, hwnd)?;
        let hwnd = target.current();
        let input = InputWorker::start_scoped(target.clone());
        let input_queue = input.queue();
        let release_flag = input.release_requested.clone();
        let (quality_feedback, quality_feedback_rx) = watch::channel::<Option<StreamFeedback>>(None);
        let (quality_report, quality_report_rx) = watch::channel::<Option<StreamQualityStatus>>(None);
        let feedback_clock = Arc::new(std::sync::Mutex::new(Instant::now() - Duration::from_secs(2)));
        let stop_tx = session_stop.clone();
        peer.on_data_channel(Box::new(move |channel| {
            let input_queue = input_queue.clone();
            let release_flag = release_flag.clone();
            let stop_tx = stop_tx.clone();
            let label = channel.label().to_owned();
            let reply_channel = channel.clone();
            let quality_feedback = quality_feedback.clone();
            let quality_report_rx = quality_report_rx.clone();
            let feedback_clock = feedback_clock.clone();
            channel.on_close(Box::new(move || {
                release_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async {})
            }));
            Box::pin(async move {
                if label != "input" && label != "state" {
                    let _ = channel.close().await;
                    return;
                }
                channel.on_message(Box::new(move |message| {
                    let input_queue = input_queue.clone();
                    let stop_tx = stop_tx.clone();
                    let reply_channel = reply_channel.clone();
                    let label = label.clone();
                    let quality_feedback = quality_feedback.clone();
                    let quality_report_rx = quality_report_rx.clone();
                    let feedback_clock = feedback_clock.clone();
                    Box::pin(async move {
                        if message.data.len() > 2048 {
                            return;
                        }
                        if let Ok(value) = serde_json::from_slice::<Value>(&message.data) {
                            if value.get("type").and_then(Value::as_str) == Some("quality_feedback") {
                                let allowed = feedback_clock.lock().map(|mut clock| {
                                    if clock.elapsed() < Duration::from_millis(1500) { return false; }
                                    *clock = Instant::now(); true
                                }).unwrap_or(false);
                                if allowed {
                                    if let Some(feedback) = StreamFeedback::from_value(&value) {
                                        let _ = quality_feedback.send(Some(feedback));
                                        let report = quality_report_rx.borrow().clone();
                                        if let Some(report) = report {
                                            if let Ok(Value::Object(mut payload)) = serde_json::to_value(report) {
                                                payload.insert("type".into(), json!("quality_status"));
                                                let _ = reply_channel.send_text(Value::Object(payload).to_string()).await;
                                            }
                                        }
                                    }
                                }
                                return;
                            }
                            if value.get("type").and_then(Value::as_str) == Some("probe") {
                                if let Some(id) = value.get("id").and_then(Value::as_u64) {
                                    let _ = reply_channel
                                        .send_text(format!(
                                            "{{\"type\":\"probe_ack\",\"id\":{id}}}"
                                        ))
                                        .await;
                                }
                                return;
                            }
                        }
                        if let Ok(event) = serde_json::from_slice::<InputEvent>(&message.data) {
                            if label == "state"
                                && !matches!(
                                    &event,
                                    InputEvent::Pointer { .. } | InputEvent::Gamepad { .. }
                                )
                            {
                                return;
                            }
                            match event {
                                InputEvent::Stop => {
                                    let _ = stop_tx.send("completed".into());
                                }
                                other => {
                                    if input_queue.enqueue(other)
                                        == InputQueueResult::DroppedTransition
                                    {
                                        let _ = reply_channel
                                            .send_text("{\"type\":\"input_overflow\"}")
                                            .await;
                                    }
                                }
                            }
                        }
                    })
                }));
            })
        }));

        let id = session_id.to_owned();
        let candidate_outgoing = outgoing.clone();
        peer.on_ice_candidate(Box::new(move |candidate| {
            let candidate_outgoing = candidate_outgoing.clone();
            let id = id.clone();
            Box::pin(async move {
                if let Some(candidate) = candidate {
                    if let Ok(init) = candidate.to_json() {
                        let candidate_type = init
                            .candidate
                            .split_whitespace()
                            .skip_while(|part| *part != "typ")
                            .nth(1)
                            .unwrap_or("unknown");
                        eprintln!("WebRTC {id}: local ICE candidate {candidate_type}");
                        let _ = candidate_outgoing.send(Envelope::new(
                            "ice",
                            &id,
                            json!({
                                "candidate": init.candidate,
                                "sdpMid": init.sdp_mid,
                                "sdpMLineIndex": init.sdp_mline_index,
                            }),
                        ));
                    }
                }
            })
        }));

        let ice_id = session_id.to_owned();
        let ice_dtls = diagnostic_transport.clone();
        peer.on_ice_connection_state_change(Box::new(move |state| {
            let id = ice_id.clone();
            let dtls = ice_dtls.clone();
            Box::pin(async move {
                eprintln!(
                    "WebRTC {id}: ICE state {state:?}; DTLS state {:?}",
                    dtls.as_ref().map(|transport| transport.state())
                );
            })
        }));

        let id = session_id.to_owned();
        let state_outgoing = outgoing.clone();
        let peer_dtls = diagnostic_transport;
        peer.on_peer_connection_state_change(Box::new(move |state| {
            let state_outgoing = state_outgoing.clone();
            let id = id.clone();
            let dtls = peer_dtls.clone();
            Box::pin(async move {
                eprintln!(
                    "WebRTC {id}: peer state {state:?}; DTLS state {:?}",
                    dtls.as_ref().map(|transport| transport.state())
                );
                match state {
                    RTCPeerConnectionState::Connected => {
                        let _ = state_outgoing.send(Envelope::status(&id, "player_connected"));
                    }
                    RTCPeerConnectionState::Failed => {
                        let _ = state_outgoing.send(Envelope::new(
                            "transport_failed",
                            &id,
                            json!({"reason": "peer_failed"}),
                        ));
                    }
                    _ => {}
                }
            })
        }));

        peer.set_remote_description(RTCSessionDescription::offer(offer_sdp)?)
            .await?;
        log_answer_timing(session_id, "remote_sdp_set", answer_started);
        let answer = peer.create_answer(None).await?;
        peer.set_local_description(answer).await?;
        log_answer_timing(session_id, "local_sdp_set", answer_started);
        let sdp = peer
            .local_description()
            .await
            .context("Local answer missing")?
            .sdp;
        eprintln!("WebRTC {session_id}: answer created ({} bytes)", sdp.len());
        log_answer_timing(session_id, "media_start_begin", answer_started);
        let mut media = Media::start(
            session_id,
            hwnd as usize,
            pid,
            video_track,
            audio_track,
            profile,
        )
        .await?;
        let mut quality_status = media.enable_quality(quality_feedback_rx);
        let quality_outgoing = outgoing.clone();
        let quality_session_id = session_id.to_owned();
        let quality_watch = tokio::spawn(async move {
            loop {
                if quality_status.borrow().bitrate_mbps == 0 {
                    let _ = quality_outgoing.send(Envelope::new("transport_failed", &quality_session_id, json!({"reason":"adaptive_encoder_failed"})));
                    break;
                }
                let _ = quality_report.send(Some(quality_status.borrow().clone()));
                if quality_status.changed().await.is_err() { break; }
            }
        });
        // Watch the canvas actually configured in the encoder. A size read
        // before SDP negotiation (or even a separate read just before capture)
        // can become stale while the game completes its startup resize.
        let (initial_client_size, initial_canvas) = media.capture_geometry();
        let initial_surface = CaptureSurfaceSignature {
            hwnd_id: hwnd as usize,
            output_canvas: initial_canvas,
        };
        log_answer_timing(session_id, "media_start_complete", answer_started);
        eprintln!("WebRTC {session_id}: window video and process audio started");
        let watch_id = session_id.to_owned();
        let initial_hwnd_id = hwnd as usize;
        let capture_started_at = Instant::now();
        let capture_watch = tokio::spawn(async move {
            let mut poll = tokio::time::interval(Duration::from_millis(500));
            let mut changed_since: Option<(CaptureSurfaceChange, Instant, Duration)> = None;
            let mut mismatch_logged = false;
            loop {
                poll.tick().await;
                let (observed_hwnd, observed_client_size, surface) = match target.refresh() {
                    Ok(Some(window)) => match current_client_size(window) {
                        Ok(size) => (
                            Some(window as usize),
                            Some(size),
                            capture_surface_signature(window as usize, size, profile),
                        ),
                        Err(_) => (Some(window as usize), None, None),
                    },
                    Ok(None) | Err(_) => (None, None, None),
                };
                let Some(change) = capture_surface_change(initial_surface, observed_hwnd, surface)
                else {
                    changed_since = None;
                    mismatch_logged = false;
                    continue;
                };
                if !mismatch_logged {
                    eprintln!(
                        "WebRTC {watch_id}: capture surface mismatch; initial [{}], observed [{}]",
                        capture_surface_description(
                            Some(initial_hwnd_id),
                            Some(initial_client_size),
                            Some(initial_surface),
                        ),
                        capture_surface_description(observed_hwnd, observed_client_size, surface,)
                    );
                    mismatch_logged = true;
                }
                let (since, grace) = match changed_since {
                    Some((previous_change, since, grace)) if previous_change == change => {
                        (since, grace)
                    }
                    _ => {
                        let since = Instant::now();
                        let grace =
                            capture_surface_recovery_grace(change, capture_started_at.elapsed());
                        changed_since = Some((change, since, grace));
                        (since, grace)
                    }
                };
                // FFmpeg's RTP sequence starts again when an encoder restarts.
                // Recover through the existing relay keyframe/init path instead
                // of restarting an encoder under the negotiated RTP stream.
                if since.elapsed() >= grace {
                    eprintln!(
                        "WebRTC {watch_id}: capture surface recovery after {} ms; initial [{}], observed [{}]",
                        grace.as_millis(),
                        capture_surface_description(
                            Some(initial_hwnd_id),
                            Some(initial_client_size),
                            Some(initial_surface),
                        ),
                        capture_surface_description(
                            observed_hwnd,
                            observed_client_size,
                            surface,
                        )
                    );
                    let _ = outgoing.send(Envelope::new(
                        "transport_failed",
                        &watch_id,
                        json!({"reason":"game_capture_surface_changed"}),
                    ));
                    break;
                }
            }
        });
        Ok((
            Self {
                peer,
                media,
                _input: input,
                capture_watch,
                quality_watch,
            },
            sdp,
        ))
    }

    pub async fn add_ice(&self, payload: &Value) -> Result<()> {
        let candidate = payload
            .get("candidate")
            .and_then(Value::as_str)
            .context("ICE candidate missing")?;
        if candidate.len() > 8_000 {
            bail!("ICE candidate too large");
        }
        let init = RTCIceCandidateInit {
            candidate: candidate.to_owned(),
            sdp_mid: payload
                .get("sdpMid")
                .and_then(Value::as_str)
                .map(str::to_owned),
            sdp_mline_index: payload
                .get("sdpMLineIndex")
                .and_then(Value::as_u64)
                .map(|n| n as u16),
            username_fragment: None,
        };
        let candidate_type = candidate
            .split_whitespace()
            .skip_while(|part| *part != "typ")
            .nth(1)
            .unwrap_or("unknown");
        self.peer
            .add_ice_candidate(init)
            .await
            .context("Failed to add remote ICE candidate")?;
        eprintln!("WebRTC: remote ICE candidate {candidate_type} accepted");
        Ok(())
    }

    pub async fn stop(mut self) {
        self.capture_watch.abort();
        self.quality_watch.abort();
        self.media.stop();
        let _ = self.peer.close().await;
    }
}

#[cfg(test)]
mod live_turn_diagnostic {
    use super::{normalize_host_ice_servers, IceServer};
    use serde_json::Value;
    use std::collections::{BTreeMap, BTreeSet};
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use webrtc::api::APIBuilder;
    use webrtc::ice::url::{ProtoType, SchemeType};
    use webrtc::peer_connection::configuration::RTCConfiguration;
    use webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy;
    use webrtc::peer_connection::RTCPeerConnection;

    static TURN_DIAGNOSTIC_ERRORS: OnceLock<Mutex<BTreeSet<&'static str>>> = OnceLock::new();
    static TURN_DIAGNOSTIC_LOGGER: TurnDiagnosticLogger = TurnDiagnosticLogger;

    struct TurnDiagnosticLogger;

    impl log::Log for TurnDiagnosticLogger {
        fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
            let target = metadata.target().to_ascii_lowercase();
            metadata.level() <= log::Level::Warn
                && (target.contains("ice") || target.contains("stun") || target.contains("turn"))
        }

        fn log(&self, record: &log::Record<'_>) {
            if !self.enabled(record.metadata()) {
                return;
            }
            let message = record.args().to_string().to_ascii_lowercase();
            let class = if message.contains("401")
                || message.contains("unauthor")
                || message.contains("credential")
                || message.contains("authentication")
            {
                "authentication"
            } else if message.contains("timeout") || message.contains("deadline") {
                "timeout"
            } else if message.contains("resolve")
                || message.contains("dns")
                || message.contains("no such host")
            {
                "dns"
            } else if message.contains("refused")
                || message.contains("unreachable")
                || message.contains("reset")
                || message.contains("network")
                || message.contains("socket")
            {
                "network"
            } else if message.contains("invalid")
                || message.contains("unsupported")
                || message.contains("protocol")
                || message.contains("parse")
            {
                "protocol"
            } else {
                "other"
            };
            if let Some(errors) = TURN_DIAGNOSTIC_ERRORS.get() {
                if let Ok(mut errors) = errors.lock() {
                    errors.insert(class);
                }
            }
        }

        fn flush(&self) {}
    }

    fn install_sanitized_logger() -> bool {
        TURN_DIAGNOSTIC_ERRORS.get_or_init(|| Mutex::new(BTreeSet::new()));
        if log::set_logger(&TURN_DIAGNOSTIC_LOGGER).is_ok() {
            log::set_max_level(log::LevelFilter::Warn);
            true
        } else {
            false
        }
    }

    #[derive(Clone, Debug, Default)]
    struct CandidateSummary {
        relay_by_protocol: BTreeMap<String, usize>,
        non_relay_candidates: usize,
    }

    impl CandidateSummary {
        fn relay_count(&self) -> usize {
            self.relay_by_protocol.values().sum()
        }

        fn add_candidate(&mut self, candidate: &str) {
            let candidate = candidate
                .strip_prefix("a=")
                .unwrap_or(candidate)
                .strip_prefix("candidate:");
            let Some(candidate) = candidate else {
                return;
            };
            let fields = candidate.split_whitespace().collect::<Vec<_>>();
            if fields.len() < 8 || fields[6] != "typ" {
                return;
            }
            if fields[7] == "relay" {
                *self
                    .relay_by_protocol
                    .entry(fields[2].to_ascii_lowercase())
                    .or_default() += 1;
            } else {
                self.non_relay_candidates += 1;
            }
        }
    }

    fn summarize_candidates(sdp: &str) -> CandidateSummary {
        let mut summary = CandidateSummary::default();
        for candidate in sdp.lines() {
            summary.add_candidate(candidate);
        }
        summary
    }

    fn turn_transport(url: &str) -> Option<&'static str> {
        let url = webrtc::ice::url::Url::parse_url(url).ok()?;
        match (url.scheme, url.proto) {
            (SchemeType::Turn, ProtoType::Udp) => Some("udp"),
            (SchemeType::Turn, ProtoType::Tcp) => Some("tcp"),
            (SchemeType::Turns, _) => Some("tls"),
            _ => None,
        }
    }

    async fn gather_relay_candidates(
        peer: &RTCPeerConnection,
    ) -> std::result::Result<(bool, CandidateSummary, CandidateSummary), ()> {
        let callback_summary = std::sync::Arc::new(Mutex::new(CandidateSummary::default()));
        let callback_summary_for_handler = callback_summary.clone();
        peer.on_ice_candidate(Box::new(move |candidate| {
            let callback_summary = callback_summary_for_handler.clone();
            Box::pin(async move {
                if let Some(candidate) = candidate {
                    if let Ok(candidate) = candidate.to_json() {
                        if let Ok(mut summary) = callback_summary.lock() {
                            summary.add_candidate(&candidate.candidate);
                        }
                    }
                }
            })
        }));
        peer.create_data_channel("turn-diagnostic", None)
            .await
            .map_err(|_| ())?;
        let offer = peer.create_offer(None).await.map_err(|_| ())?;
        let mut gathered = peer.gathering_complete_promise().await;
        peer.set_local_description(offer).await.map_err(|_| ())?;
        let completed = tokio::time::timeout(Duration::from_secs(20), gathered.recv())
            .await
            .is_ok();
        let summary = peer
            .local_description()
            .await
            .map(|description| summarize_candidates(&description.sdp))
            .ok_or(())?;
        let callback_summary = callback_summary
            .lock()
            .map(|summary| summary.clone())
            .map_err(|_| ())?;
        Ok((completed, callback_summary, summary))
    }

    #[tokio::test]
    #[ignore = "contacts configured TURN services; requires an explicit flag and a private ICE config file"]
    async fn live_turn_relay_only_allocation_diagnostic() {
        if std::env::var("P2PLAY_LIVE_TURN_DIAGNOSTIC").as_deref() != Ok("1") {
            eprintln!("Live TURN diagnostic skipped; explicit opt-in flag is unset.");
            return;
        }
        let config_path = std::env::var_os("P2PLAY_LIVE_ICE_CONFIG_PATH")
            .expect("set the private ICE config path for the live TURN diagnostic");
        let config_bytes = std::fs::read(config_path).expect("could not read private ICE config");
        let config: Value =
            serde_json::from_slice(&config_bytes).expect("private ICE config is not valid JSON");
        let servers = config
            .get("iceServers")
            .and_then(Value::as_array)
            .expect("private ICE config must contain an iceServers array")
            .iter()
            .map(|server| {
                let urls = server
                    .get("urls")
                    .map(|urls| match urls {
                        Value::String(url) => vec![url.clone()],
                        Value::Array(urls) => urls
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect(),
                        _ => Vec::new(),
                    })
                    .unwrap_or_default();
                IceServer {
                    urls,
                    username: server
                        .get("username")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    credential: server
                        .get("credential")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                }
            })
            .collect::<Vec<_>>();
        let turn_servers = servers
            .into_iter()
            .filter(|server| server.urls.iter().any(|url| turn_transport(url).is_some()))
            .collect::<Vec<_>>();
        assert!(
            !turn_servers.is_empty(),
            "ICE config contains no TURN servers"
        );
        assert!(
            turn_servers
                .iter()
                .all(|server| !server.username.is_empty() && !server.credential.is_empty()),
            "TURN credentials are missing from the private ICE config"
        );
        let configured_transports = turn_servers
            .iter()
            .flat_map(|server| server.urls.iter().filter_map(|url| turn_transport(url)))
            .collect::<BTreeSet<_>>();
        let configured_protocols = configured_transports.into_iter().collect::<Vec<_>>();
        let logger_installed = install_sanitized_logger();
        assert!(
            logger_installed,
            "could not install sanitized ICE/TURN diagnostic logger"
        );
        if let Some(errors) = TURN_DIAGNOSTIC_ERRORS.get() {
            if let Ok(mut errors) = errors.lock() {
                errors.clear();
            }
        }
        let (rtc_servers, normalization) = normalize_host_ice_servers(&turn_servers);
        assert!(
            !rtc_servers.is_empty(),
            "host ICE normalization removed every TURN URL"
        );
        let api = APIBuilder::new().build();
        let peer = api
            .new_peer_connection(RTCConfiguration {
                ice_servers: rtc_servers,
                ice_transport_policy: RTCIceTransportPolicy::Relay,
                ..Default::default()
            })
            .await
            .expect("could not create relay-only diagnostic peer");
        let gathered = gather_relay_candidates(&peer).await;
        let closed = peer.close().await;
        assert!(closed.is_ok(), "could not close diagnostic peer");
        let (completed, callback_summary, sdp_summary) =
            gathered.unwrap_or_else(|_| panic!("relay-only ICE gathering failed"));
        let callback_protocol_counts = callback_summary
            .relay_by_protocol
            .iter()
            .map(|(protocol, count)| format!("{protocol}:{count}"))
            .collect::<Vec<_>>()
            .join(",");
        let sdp_protocol_counts = sdp_summary
            .relay_by_protocol
            .iter()
            .map(|(protocol, count)| format!("{protocol}:{count}"))
            .collect::<Vec<_>>()
            .join(",");
        let error_classes = TURN_DIAGNOSTIC_ERRORS
            .get()
            .and_then(|errors| errors.lock().ok())
            .map(|errors| errors.iter().copied().collect::<Vec<_>>().join(","))
            .unwrap_or_default();
        eprintln!(
            "Live TURN diagnostic: configured transports={}; host-supported transports=udp; host URLs kept={}, dropped={}, empty servers dropped={}; gathering completed={}; logger installed={}; callback relay candidates={} [{}], non-relay={}; SDP relay candidates={} [{}], non-relay={}; sanitized ICE/TURN error classes={}",
            configured_protocols.join(","),
            normalization.kept_urls,
            normalization.dropped_urls,
            normalization.dropped_empty_servers,
            completed,
            logger_installed,
            callback_summary.relay_count(),
            callback_protocol_counts,
            callback_summary.non_relay_candidates,
            sdp_summary.relay_count(),
            sdp_protocol_counts,
            sdp_summary.non_relay_candidates,
            if error_classes.is_empty() { "none" } else { &error_classes }
        );
        assert!(completed, "relay-only ICE gathering timed out");
        assert_eq!(
            callback_summary.non_relay_candidates + sdp_summary.non_relay_candidates,
            0,
            "relay-only ICE gathering exposed a non-relay candidate"
        );
        assert!(
            callback_summary.relay_count() + sdp_summary.relay_count() > 0,
            "TURN produced no relay candidates; inspect service logs for authentication or network errors"
        );
    }
}

impl Drop for RtcSession {
    fn drop(&mut self) {
        self.capture_watch.abort();
    }
}

fn log_answer_timing(session_id: &str, phase: &str, started: Instant) {
    eprintln!(
        "WebRTC {session_id}: timing phase={phase} elapsed_ms={}",
        started.elapsed().as_millis()
    );
}
