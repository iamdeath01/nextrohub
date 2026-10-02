//! Explicit loopback-only real-game transport check. Uses the production launch,
//! media and input path; never chooses or creates a substitute game.
use crate::{
    game::GameProcess,
    media::StreamProfile,
    rtc::{Envelope, RtcSession},
};
use anyhow::{bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use std::{path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::mpsc,
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{Request, Response},
        Message,
    },
};

pub async fn run(
    exe: PathBuf,
    args: Vec<String>,
    window_process: Option<String>,
    trusted: bool,
    mode: String,
    port: u16,
    seconds: u64,
    transport: String,
) -> Result<()> {
    anyhow::ensure!(
        port > 1024 && port < 65535,
        "Select a loopback port between 1025 and 65534"
    );
    let http = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    let signal = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port + 1)).await?;
    let exe = crate::config::validate_executable(&exe)?;
    let game = tokio::task::spawn_blocking(move || {
        let launch_strategy = crate::config::LaunchStrategy::default();
        GameProcess::launch(
            &exe,
            &args,
            window_process.as_deref(),
            &launch_strategy,
            None,
            "local-browser-test",
            trusted,
        )
    })
    .await??;
    println!(
        "Actual game: {:?}; PID {}; HWND {}; client {:?}",
        game.window_title(),
        game.pid(),
        game.hwnd as usize,
        game.client_size()
    );
    let nonce = uuid::Uuid::new_v4().to_string();
    let origin = format!("http://127.0.0.1:{port}");
    let expected_path = format!("/signal/{nonce}");
    let css = include_str!("../../web/src/app/globals.css");
    let page = if transport == "relay" {
        PAGE_RELAY
    } else {
        PAGE
    };
    let html = page
        .replace("__CSS__", css)
        .replace("__WS_PORT__", &(port + 1).to_string())
        .replace("__NONCE__", &nonce);
    let http_task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = http.accept().await else {
                break;
            };
            let html = html.clone();
            tokio::spawn(async move {
                let mut request = [0u8; 4096];
                let read =
                    tokio::time::timeout(Duration::from_secs(3), stream.read(&mut request)).await;
                let valid = matches!(read, Ok(Ok(n)) if request[..n].starts_with(b"GET / HTTP/"));
                let (status, body) = if valid {
                    ("200 OK", html.as_str())
                } else {
                    ("404 Not Found", "Not found")
                };
                let header = format!("HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(header.as_bytes()).await;
                let _ = stream.write_all(body.as_bytes()).await;
            });
        }
    });
    println!("Loopback real-game browser check: {origin}/ (expires in {seconds}s)");
    let result = async {
        let (stream, _) = tokio::time::timeout(Duration::from_secs(seconds), signal.accept()).await.context("No browser receiver connected before test expired")??;
        let ws = accept_hdr_async(stream, move |request: &Request, response: Response| {
            if request.uri().path() != expected_path || request.headers().get("Origin").and_then(|v| v.to_str().ok()) != Some(origin.as_str()) {
                return Err(tokio_tungstenite::tungstenite::http::Response::builder().status(403).body(Some("Loopback test origin rejected".into())).unwrap());
            }
            Ok(response)
        }).await?;
        if transport == "relay" {
            return run_relay(ws, &game, StreamProfile::from_wire(Some(&mode)), seconds).await;
        }
        let (mut send, mut receive) = ws.split();
        let (outgoing, mut messages) = mpsc::unbounded_channel::<Envelope>();
        let (stop, mut stop_events) = mpsc::unbounded_channel::<String>();
        let mut rtc: Option<RtcSession> = None;
        let mut pending = Vec::new();
        let deadline = tokio::time::sleep(Duration::from_secs(seconds));
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => break,
                _ = tokio::signal::ctrl_c() => break,
                Some(reason) = stop_events.recv() => { println!("Browser requested stop: {reason}"); break; },
                Some(message) = messages.recv() => { send.send(Message::Text(serde_json::to_string(&message)?.into())).await?; },
                message = receive.next() => {
                    let Some(message) = message else { break };
                    let message = message?;
                    if let Message::Text(text) = message {
                        if text.len() > 256_000 { bail!("Browser message exceeds limit"); }
                        let envelope: Envelope = serde_json::from_str(&text)?;
                        match envelope.kind.as_str() {
                            "offer" if rtc.is_none() => {
                                let sdp = envelope.payload.get("sdp").and_then(serde_json::Value::as_str).context("Missing offer")?;
                                let (peer, answer) = RtcSession::answer("local-browser-test", sdp.to_owned(), &[], game.pid(), game.hwnd,
                                    StreamProfile::from_wire(Some(&mode)), outgoing.clone(), stop.clone(), true).await?;
                                for candidate in pending.drain(..) { peer.add_ice(&candidate).await?; }
                                send.send(Message::Text(serde_json::to_string(&Envelope::new("answer", "local-browser-test", serde_json::json!({"sdp": answer})))?.into())).await?;
                                rtc = Some(peer);
                            },
                            "ice" => { if let Some(peer) = &rtc { peer.add_ice(&envelope.payload).await?; } else if pending.len() < 64 { pending.push(envelope.payload); } },
                            _ => {}
                        }
                    }
                }
            }
            if !game.alive() { bail!("The actual selected game exited"); }
        }
        if let Some(peer) = rtc { peer.stop().await; }
        Ok::<_, anyhow::Error>(())
    }.await;
    http_task.abort();
    drop(game);
    result
}

async fn run_relay(
    ws: tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    game: &GameProcess,
    profile: StreamProfile,
    seconds: u64,
) -> Result<()> {
    let (mut sender, mut receiver) = ws.split();
    let (pid, hwnd) = (game.pid(), game.hwnd as usize);
    let mut encoder = tokio::task::spawn_blocking(move || {
        crate::relay::RelayEncoder::start("local-relay-test", pid, hwnd, profile)
    })
    .await??;
    let input = crate::input::InputWorker::start(pid, game.hwnd);
    let queue = input.queue();
    let mut packetizer = crate::relay::FragmentedMp4Packetizer::default();
    let mut chunk = [0u8; 16384];
    let mut init_bytes = Vec::new();
    let mut sample = Vec::new();
    let deadline = tokio::time::sleep(Duration::from_secs(seconds));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => break,
            _ = tokio::signal::ctrl_c() => break,
            read = encoder.output.read(&mut chunk) => {
                let n = read?;
                if n == 0 { bail!("Selected game relay encoder exited"); }
                for unit in packetizer.push(&chunk[..n])? {
                    if unit.kind == 0 { init_bytes = unit.bytes.clone(); }
                    if unit.kind == 1 && sample.len() < 4_000_000 { sample.extend_from_slice(&unit.bytes); }
                    tokio::time::timeout(Duration::from_secs(1), sender.send(Message::Binary(crate::relay::wire_unit(unit).into()))).await??;
                }
            },
            message = receiver.next() => {
                let Some(Ok(Message::Text(text))) = message else { break; };
                if text.len() > 2048 { continue; }
                if let Ok(event) = serde_json::from_str::<crate::input::InputEvent>(&text) {
                    if matches!(event, crate::input::InputEvent::Stop) { break; }
                    queue.enqueue(event);
                }
            }
        }
    }
    drop(encoder);
    // Sample comes only from the actual selected game, for codec/keyframe QA.
    if !sample.is_empty() {
        init_bytes.extend(sample);
        let dir = crate::config::path()?
            .parent()
            .context("No host config directory")?
            .join("stream-checks");
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("actual-game-relay.mp4");
        std::fs::write(&path, init_bytes)?;
        println!("Actual game relay sample saved locally: {}", path.display());
    }
    Ok(())
}

const PAGE_RELAY: &str = include_str!("local_relay.html");

const PAGE: &str = r#"<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>P2Playr actual game stream check</title><style>__CSS__
#audit{position:fixed;z-index:25;top:10px;left:10px;background:#000a;color:white;font:12px monospace;padding:8px;pointer-events:none}#sound{position:fixed;z-index:26;top:12px;right:12px}#test-keys{position:fixed;z-index:26;bottom:12px;left:12px;display:flex;gap:8px}</style></head><body class="player-open"><div class="player-shell is-phone-mode"><div class="player-video-wrap"><video class="player-video" tabindex="0" aria-label="Actual game stream" autoplay playsinline muted></video></div></div><pre id="audit">Connecting actual game…</pre><button id="sound">Enable audio</button><div id="test-keys" aria-label="Real game input checks"><button data-key="Enter">Send Enter</button><button data-key="KeyF">Send F</button><button data-key="Escape">Send Escape</button><button data-key="ArrowDown">Send Down</button></div><script>
const video=document.querySelector('video'), panel=document.querySelector('#audit');
const pc=new RTCPeerConnection({iceServers:[]}); const media=new MediaStream();
pc.addTransceiver('video',{direction:'recvonly'});pc.addTransceiver('audio',{direction:'recvonly'});
const input=pc.createDataChannel('input',{ordered:true}); const state=pc.createDataChannel('state',{ordered:false,maxRetransmits:0});
const ws=new WebSocket('ws://127.0.0.1:__WS_PORT__/signal/__NONCE__'); let pending=[]; let seq=0;
window.audit={inputSent:0};function send(m,replaceable=false){const ch=replaceable?state:input;if(ch.readyState==='open'){ch.send(JSON.stringify({...m,sequence:++seq}));window.audit.inputSent++}}
const testHeld=new Set(),testTimers=new Map();
function releaseAll(){for(const timer of testTimers.values())clearTimeout(timer);testTimers.clear();testHeld.clear();send({type:'release_all'})}
for(const button of document.querySelectorAll('[data-key]'))button.onclick=()=>{const code=button.dataset.key;if(testHeld.has(code)||input.readyState!=='open')return;testHeld.add(code);send({type:'key',code,down:true});testTimers.set(code,setTimeout(()=>{testTimers.delete(code);testHeld.delete(code);send({type:'key',code,down:false})},120))};
function signal(type,payload){ws.send(JSON.stringify({type,sessionId:'local-browser-test',payload}))}
ws.onopen=async()=>{const offer=await pc.createOffer();await pc.setLocalDescription(offer);signal('offer',{sdp:offer.sdp})};
pc.onicecandidate=e=>{if(e.candidate)signal('ice',e.candidate.toJSON())};
ws.onmessage=async e=>{const m=JSON.parse(e.data);if(m.type==='answer'){window.audit.answer=m.payload.sdp;await pc.setRemoteDescription({type:'answer',sdp:m.payload.sdp});for(const c of pending)await pc.addIceCandidate(c);pending=[]}if(m.type==='ice'){if(pc.remoteDescription)await pc.addIceCandidate(m.payload);else pending.push(m.payload)}};
pc.ontrack=e=>{media.addTrack(e.track);video.srcObject=media;video.play().catch(()=>{})};
document.querySelector('#sound').onclick=()=>{video.muted=false;video.play()};
function point(e){const r=video.getBoundingClientRect();const scale=Math.min(r.width/video.videoWidth,r.height/video.videoHeight);const w=video.videoWidth*scale,h=video.videoHeight*scale;const left=r.left+(r.width-w)/2,top=r.top+(r.height-h)/2;if(e.clientX<left||e.clientX>left+w||e.clientY<top||e.clientY>top+h)return null;return{x:(e.clientX-left)/w,y:(e.clientY-top)/h}}
video.onpointerdown=e=>{const p=point(e);if(!p)return;e.preventDefault();video.setPointerCapture(e.pointerId);send({type:'mouse',dx:0,dy:0,...p,buttons:e.button===2?2:1})};
video.onpointermove=e=>{const p=point(e);if(p)send({type:'pointer',dx:0,dy:0,...p},true)};
video.onpointerup=video.onpointercancel=()=>send({type:'mouse',dx:0,dy:0,buttons:0});video.oncontextmenu=e=>e.preventDefault();
document.onkeydown=e=>{if(e.target.closest('button'))return;e.preventDefault();if(!e.repeat)send({type:'key',code:e.code,down:true})};document.onkeyup=e=>{if(e.target.closest('button'))return;e.preventDefault();send({type:'key',code:e.code,down:false})};window.onblur=releaseAll;window.onpagehide=releaseAll;document.onvisibilitychange=()=>{if(document.hidden)releaseAll()};input.onclose=()=>{for(const timer of testTimers.values())clearTimeout(timer);testTimers.clear();testHeld.clear()};
setInterval(async()=>{const stats=await pc.getStats();const reports=[...stats.values()];const v=reports.find(s=>s.type==='inbound-rtp'&&s.kind==='video'),a=reports.find(s=>s.type==='inbound-rtp'&&s.kind==='audio');const pair=reports.find(s=>s.type==='candidate-pair'&&s.nominated&&s.state==='succeeded');Object.assign(window.audit,{connection:pc.connectionState,inputReady:input.readyState,stateReady:state.readyState,videoWidth:video.videoWidth,videoHeight:video.videoHeight,currentTime:video.currentTime,framesDecoded:v?.framesDecoded,framesDropped:v?.framesDropped,audioPackets:a?.packetsReceived,rttMs:pair?.currentRoundTripTime*1000,videoRect:video.getBoundingClientRect().toJSON()});panel.textContent=JSON.stringify({...window.audit,answer:undefined},null,2)},1000);
</script></body></html>"#;
