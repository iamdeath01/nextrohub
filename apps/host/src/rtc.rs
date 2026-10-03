use crate::input::{InputEvent, InputQueueResult, InputWorker};
use crate::media::{current_client_size, Media, StreamProfile};
use crate::window_target::GameWindowTarget;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264, MIME_TYPE_OPUS};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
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

pub struct RtcSession {
    peer: Arc<RTCPeerConnection>,
    media: Media,
    _input: InputWorker,
    capture_watch: tokio::task::JoinHandle<()>,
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
        let servers = ice_servers
            .iter()
            .map(|server| RTCIceServer {
                urls: server.urls.clone(),
                username: server.username.clone(),
                credential: server.credential.clone(),
            })
            .collect();
        let peer = Arc::new(
            api.new_peer_connection(RTCConfiguration {
                ice_servers: servers,
                ..Default::default()
            })
            .await?,
        );
        eprintln!(
            "WebRTC {session_id}: peer created with {} ICE server entries; TURN entries={}",
            ice_servers.len(),
            ice_servers
                .iter()
                .filter(|server| server
                    .urls
                    .iter()
                    .any(|url| url.starts_with("turn:") || url.starts_with("turns:")))
                .count()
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
        let initial_surface = (hwnd as usize, current_client_size(hwnd)?);
        let input = InputWorker::start_scoped(target.clone());
        let input_queue = input.queue();
        let release_flag = input.release_requested.clone();
        let stop_tx = session_stop.clone();
        peer.on_data_channel(Box::new(move |channel| {
            let input_queue = input_queue.clone();
            let release_flag = release_flag.clone();
            let stop_tx = stop_tx.clone();
            let label = channel.label().to_owned();
            let reply_channel = channel.clone();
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
                    Box::pin(async move {
                        if message.data.len() > 2048 {
                            return;
                        }
                        if let Ok(value) = serde_json::from_slice::<Value>(&message.data) {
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
        let media = Media::start(
            session_id,
            hwnd as usize,
            pid,
            video_track,
            audio_track,
            profile,
        )
        .await?;
        log_answer_timing(session_id, "media_start_complete", answer_started);
        eprintln!("WebRTC {session_id}: window video and process audio started");
        let watch_id = session_id.to_owned();
        let capture_watch = tokio::spawn(async move {
            let mut poll = tokio::time::interval(Duration::from_millis(500));
            let mut changed_since: Option<Instant> = None;
            loop {
                poll.tick().await;
                let surface = match target.refresh() {
                    Ok(Some(window)) => current_client_size(window)
                        .ok()
                        .map(|size| (window as usize, size)),
                    Ok(None) => None,
                    Err(error) => {
                        eprintln!("WebRTC {watch_id}: tracked game ended: {error:#}");
                        let _ = session_stop.send("host_fault".into());
                        break;
                    }
                };
                if surface == Some(initial_surface) {
                    changed_since = None;
                    continue;
                }
                let since = changed_since.get_or_insert_with(Instant::now);
                // FFmpeg's RTP sequence starts again when an encoder restarts.
                // Recover through the existing relay keyframe/init path instead
                // of restarting an encoder under the negotiated RTP stream.
                let grace = if surface.is_some() {
                    Duration::from_secs(1)
                } else {
                    Duration::from_secs(5)
                };
                if since.elapsed() >= grace {
                    eprintln!(
                        "WebRTC {watch_id}: game capture surface changed; recovering through relay"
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
        self.media.stop();
        let _ = self.peer.close().await;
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
