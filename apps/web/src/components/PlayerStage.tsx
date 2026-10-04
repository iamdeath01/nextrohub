"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ArrowLeft, Check, Coins, Gamepad2, Info, LoaderCircle, Maximize2, Minimize2, MousePointer2, Radio, RotateCw, Settings2, Signal, Volume2, WifiOff, X } from "lucide-react";
import { api, post, wsUrl, API_URL, type Session } from "@/lib/api";
import { connectionLabel, formatDuration, gamepadMessage, InputArbiter, type InputMessage } from "@/lib/input";
import { pointToVideo, videoGeometry, type VideoFit, type VideoGeometry } from "@/lib/videoGeometry";
import { Fmp4Parser, RelayMediaQueue, type Fmp4Unit } from "@/lib/fmp4";
import { VirtualGamepad } from "@/components/VirtualGamepad";
import { bindingOptions, screenLookGain, type TouchSettings } from "@/lib/touchProfile";
import { RelativeMotionQueue, screenGestureMovement, shouldTapScreen, startScreenGesture, type ScreenGesture } from "@/lib/screenGesture";
import { elapsedSessionSeconds } from "@/lib/sessionTimer";
import { sessionEndMessage } from "@/lib/sessionEndMessage";
import { togglePlayerFullscreen } from "@/lib/playerFullscreen";
import { recoverRelayPlayback, receiverBufferTarget } from "@/lib/livePlayback";
import { streamQualityFeedback, readStreamQualityPreference, streamQualityLabel, type StreamQualityPreference } from "@/lib/streamQuality";
import { CumulativeCamera } from "@/lib/cumulativeCamera";

type Signal = { type: string; sessionId: string; id?: number; payload?: Record<string, unknown> };
export type PlayMode = "phone" | "pc";
type ApiBuild = { version?: string; buildId?: string; protocolMajor?: number };
type HostBuild = { version?: string; buildId?: string; protocolMajor?: number | null };
type Metrics = {
  rttMs?: number;
  inputRttMs?: number;
  packetLoss?: number;
  jitterMs?: number;
  jitterBufferAverageMs?: number;
  jitterBufferMinimumMs?: number;
  droppedFrames?: number;
  decodeMs?: number;
  bitrateMbps?: number;
  networkPath?: string;
  relayBufferMs?: number;
  relayQueueBytes?: number;
  relayQueueAgeMs?: number;
  relayDroppedSegments?: number;
  relayRttMs?: number;
  resolution?: string;
  fps?: number;
};
type RouteEvent = { at: string; message: string };
type RelayMediaSourceState = {
  generation: number;
  source: MediaSource;
  objectUrl: string;
  buffer: SourceBuffer | null;
  sourceOpenHandler: (() => void) | null;
  updateEndHandler: (() => void) | null;
  disposed: boolean;
  objectUrlRevoked: boolean;
  initAppended: boolean;
  playbackConfirmed: boolean;
};
type CandidatePairSummary = { state: string; selected: boolean; nominated: boolean; localType: string; remoteType: string; rttMs?: number };
type InboundVideoSummary = { packetsReceived: number; bytesReceived: number; framesDecoded: number; packetsLost: number };
type RouteStatsSample = { at: string; peer: string; ice: string; selectedPath: string | null; candidatePairs: CandidatePairSummary[]; inboundVideo: InboundVideoSummary | null };
type Diagnostics = {
  peer: string; ice: string; signal: string; answer: boolean; localIce: number; remoteIce: number;
  routeReason: string; routeEvents: RouteEvent[]; selectedPath: string | null;
  candidatePairs: CandidatePairSummary[]; inboundVideo: InboundVideoSummary | null;
  lastStatsAt: string | null; samples: RouteStatsSample[];
};
type DisplayInfo = {
  geometry: VideoGeometry;
  stageLeft: number; stageTop: number; stageWidth: number; stageHeight: number;
  stageRect: { left: number; top: number; width: number; height: number };
  videoRect: { left: number; top: number; width: number; height: number };
  intrinsicVideo: { width: number; height: number };
  layoutViewport: { width: number; height: number; devicePixelRatio: number };
  visualViewport: { width: number; height: number; offsetLeft: number; offsetTop: number; pageLeft: number; pageTop: number; scale: number } | null;
  fullscreen: boolean;
  safeArea: { top: number; right: number; bottom: number; left: number };
  fullscreenElement: string | null;
  screen: { width: number; height: number; orientation: string; angle: number | null };
  stageStyle: { position: string; width: string; height: string; inset: string; transform: string; overflow: string };
  videoStyle: { width: string; height: string; objectFit: string; objectPosition: string; transform: string };
  ancestors: Array<{ tag: string; className: string; position: string; transform: string; filter: string; contain: string; overflow: string; rect: { left: number; top: number; width: number; height: number } }>;
};

const terminalStatuses = new Set(["ENDED", "USAGE_FINALIZED", "SETTLED", "FAILED", "CANCELLED"]);

function coinAmount(units: number, scale: number) {
  return (units / (scale || 100)).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function stageText(status: string) {
  const normalized = status.toUpperCase();
  if (["CREATED", "RESERVED", "PAYMENT_CONFIRMED"].includes(normalized)) return "Finding the fastest route";
  if (normalized === "HOST_CONNECTED") return "The PC owner may need to finish game updates or sign in, then press Play on the PC.";
  if (normalized === "GAME_LAUNCHED") return "Starting your game";
  if (normalized === "PLAYER_CONNECTED") return "Optimizing your stream";
  return "Connecting to your game";
}

export function PlayerStage({ session: initialSession, gameTitle, playMode, personalFree = false, onReturn, onSwitchHost }: { session: Session; gameTitle: string; playMode: PlayMode; personalFree?: boolean; onReturn: () => void; onSwitchHost: () => void }) {
  const [session, setSession] = useState(initialSession);
  const [connection, setConnection] = useState<"connecting" | "connected" | "reconnecting" | "failed">("connecting");
  const [transport, setTransport] = useState<"webrtc" | "relay" | null>(null);
  const [qualityPreference, setQualityPreference] = useState<StreamQualityPreference>("auto");
  const qualityPreferenceRef = useRef<StreamQualityPreference>("auto");
  const [encoderQuality, setEncoderQuality] = useState<{ bitrateMbps: number; adaptive: boolean; reason: string } | null>(null);
  useEffect(() => {
    // Accessing the storage object itself can fail in restricted browsers.
    try {
      const preference = readStreamQualityPreference(localStorage);
      setQualityPreference(preference); qualityPreferenceRef.current = preference;
    } catch { /* Auto is the safe default when browser storage is unavailable. */ }
  }, []);
  const changeQualityPreference = (value: StreamQualityPreference) => {
    setQualityPreference(value); qualityPreferenceRef.current = value;
    try { localStorage.setItem("p2playr-stream-quality", value); } catch { /* Private browsing may deny storage. */ }
  };
  const [controlReady, setControlReady] = useState(false);
  const [error, setError] = useState("");
  const [ended, setEnded] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [metrics, setMetrics] = useState<Metrics>({});
  const [details, setDetails] = useState(false);
  const [diagnostics, setDiagnostics] = useState<Diagnostics>({ peer: "new", ice: "new", signal: "connecting", answer: false, localIce: 0, remoteIce: 0, routeReason: "Waiting for direct connection setup", routeEvents: [], selectedPath: null, candidatePairs: [], inboundVideo: null, lastStatsAt: null, samples: [] });
  const [gamepadName, setGamepadName] = useState("");
  const [touchShown, setTouchShown] = useState(playMode === "phone");
  const [tapAction, setTapAction] = useState("MouseLeft");
  const [screenSettings, setScreenSettings] = useState<Pick<TouchSettings, "screenMode" | "sensitivity" | "aimSensitivity" | "verticalSensitivity">>({ screenMode: "look", sensitivity: 18, aimSensitivity: 0.55, verticalSensitivity: 1 });
  const screenSettingsRef = useRef(screenSettings);
  const [videoFit, setVideoFitState] = useState<VideoFit>("contain");
  const [displayInfo, setDisplayInfo] = useState<DisplayInfo | null>(null);
  const [apiBuild, setApiBuild] = useState<ApiBuild>({});
  const [hostBuild, setHostBuild] = useState<HostBuild>({});
  const [reportCopied, setReportCopied] = useState(false);
  const [reportCopyFailed, setReportCopyFailed] = useState(false);
  const [inputQueueWarning, setInputQueueWarning] = useState("");
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [pointerLocked, setPointerLocked] = useState(false);
  const [pointerLockNotice, setPointerLockNotice] = useState("");
  const [showExitConfirm, setShowExitConfirm] = useState(false);
  const [expandedPlayer, setExpandedPlayer] = useState(false);
  const [fullscreenNotice, setFullscreenNotice] = useState("");
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const safeAreaRef = useRef<HTMLDivElement>(null);
  const peerRef = useRef<RTCPeerConnection | null>(null);
  const routeEventWriterRef = useRef<(message: string) => void>(() => {});
  const wsRef = useRef<WebSocket | null>(null);
  const relayRef = useRef<WebSocket | null>(null);
  const inputRef = useRef<RTCDataChannel | null>(null);
  const stateInputRef = useRef<RTCDataChannel | null>(null);
  const inputArbiterRef = useRef(new InputArbiter());
  const pendingReliableInput = useRef<InputMessage[]>([]);
  const reliableFlushTimer = useRef<number | null>(null);
  const flushReliableRef = useRef<() => void>(() => {});
  const stateSequence = useRef(0);
  const pendingPointer = useRef<Extract<InputMessage, { type: "pointer" }> | null>(null);
  const relativeMotion = useRef(new RelativeMotionQueue());
  const cumulativeCamera = useRef(new CumulativeCamera());
  const cameraSupported = useRef(false);
  const cameraTimer = useRef<number | null>(null);
  const cameraTailTimer = useRef<number | null>(null);
  const lastCameraFlush = useRef(0);
  const lastMotionFlush = useRef(0);
  const pointerFrame = useRef<number | null>(null);
  const videoGeometryRef = useRef<VideoGeometry | null>(null);
  const mediaRef = useRef<MediaStream>(new MediaStream());
  const pendingIce = useRef<RTCIceCandidateInit[]>([]);
  const probeCounter = useRef(0);
  const pendingProbes = useRef(new Map<number, number>());
  const keysDown = useRef(new Set<string>());
  const previousPad = useRef("");
  const gamepadWasConnected = useRef(false);
  const stopRef = useRef(false);
  const offerSentRef = useRef(false);
  const offerRef = useRef<(() => Promise<void>) | null>(null);
  const lastGamepadAt = useRef(0);
  const pendingGamepad = useRef<Extract<InputMessage, { type: "gamepad" }> | null>(null);
  const gamepadTimer = useRef<number | null>(null);
  const touchGesture = useRef<ScreenGesture | null>(null);
  const touchHoldTimer = useRef<number | null>(null);
  const touchReleaseTimer = useRef<number | null>(null);

  useEffect(() => {
    if (playMode !== "pc") return;
    const onLockChange = () => setPointerLocked(document.pointerLockElement === videoRef.current);
    const onLockError = () => {
      setPointerLocked(false);
      setPointerLockNotice("Mouse capture was blocked. Click the game picture to aim without capture.");
    };
    document.addEventListener("pointerlockchange", onLockChange);
    document.addEventListener("pointerlockerror", onLockError);
    onLockChange();
    return () => {
      document.removeEventListener("pointerlockchange", onLockChange);
      document.removeEventListener("pointerlockerror", onLockError);
      if (document.pointerLockElement === videoRef.current) document.exitPointerLock?.();
    };
  }, [playMode]);

  useEffect(() => {
    let alive = true;
    void api<ApiBuild & { service?: string }>("/version").then(value => { if (alive) setApiBuild(value); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const updateBuildDiagnostics = useCallback((payload: Record<string, unknown>) => {
    if (typeof payload.apiBuildId === "string" || typeof payload.apiVersion === "string") {
      setApiBuild(current => ({ version: typeof payload.apiVersion === "string" ? payload.apiVersion : current.version,
        buildId: typeof payload.apiBuildId === "string" ? payload.apiBuildId : current.buildId,
        protocolMajor: typeof payload.apiProtocolMajor === "number" ? payload.apiProtocolMajor : current.protocolMajor }));
    }
    if (typeof payload.hostBuildVersion === "string" || typeof payload.hostBuildId === "string") {
      setHostBuild(current => ({ version: typeof payload.hostBuildVersion === "string" ? payload.hostBuildVersion : current.version,
        buildId: typeof payload.hostBuildId === "string" ? payload.hostBuildId : current.buildId,
        protocolMajor: typeof payload.hostProtocolMajor === "number" ? payload.hostProtocolMajor : current.protocolMajor ?? null }));
    }
  }, []);

  useEffect(() => {
    const saved = localStorage.getItem(`nextrohub:tap-action:${gameTitle.toLowerCase()}`);
    if (saved && bindingOptions.some(([value]) => value === saved)) setTapAction(saved);
  }, [gameTitle]);

  useEffect(() => {
    const saved = localStorage.getItem("p2playr:video-fit:v1");
    if (saved === "contain" || saved === "cover") setVideoFitState(saved);
  }, []);

  const setVideoFit = useCallback((fit: VideoFit) => {
    setVideoFitState(fit);
    localStorage.setItem("p2playr:video-fit:v1", fit);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    const stage = stageRef.current;
    if (!video || !stage) return;
    let frame = 0;
    let signature = "";
    const measure = () => {
      const stageRect = stage.getBoundingClientRect();
      const videoRect = video.getBoundingClientRect();
      const geometry = videoGeometry(
        { left: videoRect.left, top: videoRect.top, width: videoRect.width, height: videoRect.height },
        video.videoWidth, video.videoHeight, videoFit,
      );
      videoGeometryRef.current = geometry;
      const safe = safeAreaRef.current ? getComputedStyle(safeAreaRef.current) : null;
      const stageStyle = getComputedStyle(stage);
      const videoStyle = getComputedStyle(video);
      const ancestors: DisplayInfo["ancestors"] = [];
      let ancestor = stage.parentElement;
      while (ancestor && ancestors.length < 8) {
        const style = getComputedStyle(ancestor);
        const rect = ancestor.getBoundingClientRect();
        ancestors.push({
          tag: ancestor.tagName.toLowerCase(),
          className: typeof ancestor.className === "string" ? ancestor.className : "",
          position: style.position,
          transform: style.transform,
          filter: style.filter,
          contain: style.contain,
          overflow: style.overflow,
          rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        });
        ancestor = ancestor.parentElement;
      }
      const orientation = screen.orientation;
      const fullscreenElement = document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement;
      const info: DisplayInfo = {
        geometry,
        stageLeft: stageRect.left,
        stageTop: stageRect.top,
        stageWidth: stageRect.width,
        stageHeight: stageRect.height,
        stageRect: { left: stageRect.left, top: stageRect.top, width: stageRect.width, height: stageRect.height },
        videoRect: { left: videoRect.left, top: videoRect.top, width: videoRect.width, height: videoRect.height },
        intrinsicVideo: { width: video.videoWidth, height: video.videoHeight },
        layoutViewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 },
        visualViewport: window.visualViewport ? {
          width: window.visualViewport.width, height: window.visualViewport.height,
          offsetLeft: window.visualViewport.offsetLeft, offsetTop: window.visualViewport.offsetTop,
          pageLeft: window.visualViewport.pageLeft, pageTop: window.visualViewport.pageTop,
          scale: window.visualViewport.scale,
        } : null,
        fullscreen: Boolean(fullscreenElement && fullscreenElement.contains(stage)) || Boolean(
          (video as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen,
        ),
        safeArea: {
          top: Number.parseFloat(safe?.paddingTop || "0") || 0,
          right: Number.parseFloat(safe?.paddingRight || "0") || 0,
          bottom: Number.parseFloat(safe?.paddingBottom || "0") || 0,
          left: Number.parseFloat(safe?.paddingLeft || "0") || 0,
        },
        fullscreenElement: fullscreenElement
          ? `${fullscreenElement.tagName.toLowerCase()}.${typeof (fullscreenElement as HTMLElement).className === "string" ? (fullscreenElement as HTMLElement).className : ""}`
          : null,
        screen: { width: screen.width, height: screen.height, orientation: orientation?.type || "unavailable", angle: orientation?.angle ?? null },
        stageStyle: {
          position: stageStyle.position, width: stageStyle.width, height: stageStyle.height,
          inset: stageStyle.inset, transform: stageStyle.transform, overflow: stageStyle.overflow,
        },
        videoStyle: {
          width: videoStyle.width, height: videoStyle.height, objectFit: videoStyle.objectFit,
          objectPosition: videoStyle.objectPosition, transform: videoStyle.transform,
        },
        ancestors,
      };
      const nextSignature = JSON.stringify(info);
      if (nextSignature !== signature) { signature = nextSignature; setDisplayInfo(info); }
    };
    const schedule = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(stage);
    observer?.observe(video);
    video.addEventListener("loadedmetadata", schedule);
    video.addEventListener("resize", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", schedule);
    document.addEventListener("fullscreenchange", schedule);
    document.addEventListener("webkitfullscreenchange", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    schedule();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
      video.removeEventListener("loadedmetadata", schedule);
      video.removeEventListener("resize", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", schedule);
      document.removeEventListener("fullscreenchange", schedule);
      document.removeEventListener("webkitfullscreenchange", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      videoGeometryRef.current = null;
    };
  }, [videoFit]);

  const flushReliable = useCallback(() => {
    if (reliableFlushTimer.current !== null) {
      window.clearTimeout(reliableFlushTimer.current);
      reliableFlushTimer.current = null;
    }
    const channel = inputRef.current;
    const relay = relayRef.current;
    const useRtc = channel?.readyState === "open";
    const useRelay = !useRtc && relay?.readyState === WebSocket.OPEN;
    while (pendingReliableInput.current.length && (useRtc || useRelay)) {
      const buffered = useRtc ? channel!.bufferedAmount : relay!.bufferedAmount;
      if (buffered >= 48_000) break;
      const next = pendingReliableInput.current.shift()!;
      try {
        if (useRtc) channel!.send(JSON.stringify(next));
        else relay!.send(JSON.stringify({ type: "input", sessionId: initialSession.id, payload: next }));
      } catch {
        pendingReliableInput.current.unshift(next);
        break;
      }
    }
    if (pendingReliableInput.current.length) {
      reliableFlushTimer.current = window.setTimeout(() => flushReliableRef.current(), 25);
    }
  }, [initialSession.id]);
  flushReliableRef.current = flushReliable;

  const sendInput = useCallback((message: InputMessage, source = "page", bypassArbiter = false) => {
    const channel = inputRef.current;
    const stateChannel = stateInputRef.current;
    const relay = relayRef.current;
    if (channel?.readyState !== "open" && stateChannel?.readyState !== "open" && relay?.readyState !== WebSocket.OPEN) return;
    const outgoing = bypassArbiter || message.type === "stop" || message.type === "release_all"
      ? [message]
      : inputArbiterRef.current.apply(source, message);
    const writeReliable = (next: InputMessage) => {
      if (pendingReliableInput.current.length >= 128) {
        pendingReliableInput.current.length = 0;
        pendingReliableInput.current.push(...inputArbiterRef.current.releaseAll());
        pendingReliableInput.current.push({ type: "mouse", dx: 0, dy: 0, buttons: 0 }, gamepadMessage([], []));
        setInputQueueWarning("Controls were released because input fell behind. Wait for the connection to recover, then continue.");
        window.setTimeout(() => setInputQueueWarning(""), 5000);
      } else pendingReliableInput.current.push(next);
      flushReliableRef.current();
    };
    const writeReplaceable = (next: Extract<InputMessage, { type: "pointer" | "gamepad" }>) => {
      // Only absolute cursor positions and controller snapshots are replaceable.
      const sequenced = { ...next, sequence: (stateSequence.current = (stateSequence.current + 1) >>> 0) };
      if (stateChannel?.readyState === "open" && stateChannel.bufferedAmount < 16_000) {
        stateChannel.send(JSON.stringify(sequenced));
      } else if (stateChannel?.readyState !== "open" && relay?.readyState === WebSocket.OPEN && relay.bufferedAmount < 16_000) {
        relay.send(JSON.stringify({ type: "input", sessionId: initialSession.id, payload: sequenced }));
      }
      // Relative camera displacement uses the ordered path below: replacing
      // one delta with the next loses distance, unlike absolute cursor state.
    };
    for (const nextMessage of outgoing) {
      if (nextMessage.type === "pointer" && nextMessage.x === undefined && nextMessage.y === undefined && cameraSupported.current && stateChannel?.readyState === "open") {
        cumulativeCamera.current.add(nextMessage.dx, nextMessage.dy);
        const flushCamera = () => {
          cameraTimer.current = null;
          if (stateChannel.readyState !== "open" || stateChannel.bufferedAmount > 4_000) return;
          lastCameraFlush.current = performance.now();
          stateChannel.send(JSON.stringify({ ...cumulativeCamera.current.snapshot(), sequence: (stateSequence.current = (stateSequence.current + 1) >>> 0) }));
        };
        if (performance.now() - lastCameraFlush.current >= 8) {
          if (cameraTimer.current !== null) window.clearTimeout(cameraTimer.current);
          flushCamera();
        } else if (cameraTimer.current === null) cameraTimer.current = window.setTimeout(flushCamera, 8);
        // A reliable final total recovers a lost last packet, independently of
        // subsequent fast-path motion. Sequence checks prevent stale replay.
        if (cameraTailTimer.current !== null) window.clearTimeout(cameraTailTimer.current);
        cameraTailTimer.current = window.setTimeout(() => {
          cameraTailTimer.current = null;
          if (channel?.readyState === "open") writeReliable({ ...cumulativeCamera.current.snapshot(), sequence: (stateSequence.current = (stateSequence.current + 1) >>> 0) });
        }, 50);
        continue;
      }
      if (nextMessage.type === "pointer") {
        pendingPointer.current = nextMessage.x !== undefined && nextMessage.y !== undefined
          ? nextMessage
          : null;
        if (pendingPointer.current) relativeMotion.current.clear();
        if (nextMessage.x === undefined && nextMessage.y === undefined) {
          relativeMotion.current.add(nextMessage.dx, nextMessage.dy, performance.now());
          pendingPointer.current = null;
        }
        const flushPointer = (at: number) => {
          pointerFrame.current = null;
          const next = pendingPointer.current;
          pendingPointer.current = null;
          if (next) writeReplaceable(next);
          const reliableOpen = channel?.readyState === "open" || relay?.readyState === WebSocket.OPEN;
          const buffered = channel?.readyState === "open" ? channel.bufferedAmount : relay?.bufferedAmount ?? Infinity;
          if (reliableOpen && buffered < 16_000 && pendingReliableInput.current.length === 0 && at - lastMotionFlush.current >= 16) {
            lastMotionFlush.current = at;
            for (const delta of relativeMotion.current.take(at)) {
              // Re-read held buttons at send time, so swiping never releases
              // Fire/Aim or replays an old button state after finger-up.
              for (const mouse of inputArbiterRef.current.apply("camera-motion", { type: "mouse", ...delta })) writeReliable(mouse);
            }
          } else relativeMotion.current.take(at, 0); // Enforce age limit during backpressure.
          if (relativeMotion.current.hasPending) pointerFrame.current = window.requestAnimationFrame(flushPointer);
        };
        if (pointerFrame.current === null) pointerFrame.current = window.requestAnimationFrame(flushPointer);
        continue;
      }
      if (nextMessage.type !== "gamepad") { writeReliable(nextMessage); continue; }
      const neutral = nextMessage.axes.every(value => Math.abs(value) < 0.001) && nextMessage.buttons.every(value => value < 0.001);
      const sequenced = { ...nextMessage, sequence: (stateSequence.current = (stateSequence.current + 1) >>> 0) };
      if (neutral) {
        if (gamepadTimer.current !== null) window.clearTimeout(gamepadTimer.current);
        gamepadTimer.current = null;
        pendingGamepad.current = null;
        writeReliable(sequenced);
        continue;
      }
      pendingGamepad.current = sequenced;
      const flush = () => {
        if (pendingGamepad.current) writeReplaceable(pendingGamepad.current);
        pendingGamepad.current = null;
        lastGamepadAt.current = performance.now();
        gamepadTimer.current = null;
      };
      const delay = 33 - (performance.now() - lastGamepadAt.current);
      if (delay <= 0) flush();
      else if (gamepadTimer.current === null) gamepadTimer.current = window.setTimeout(flush, delay);
    }
  }, [initialSession.id]);

  const releaseAllInputs = useCallback(() => {
    if (cameraTimer.current !== null) window.clearTimeout(cameraTimer.current);
    if (cameraTailTimer.current !== null) window.clearTimeout(cameraTailTimer.current);
    cameraTimer.current = cameraTailTimer.current = null;
    cumulativeCamera.current.reset();
    if (touchHoldTimer.current !== null) window.clearTimeout(touchHoldTimer.current);
    if (touchReleaseTimer.current !== null) window.clearTimeout(touchReleaseTimer.current);
    touchHoldTimer.current = null;
    touchReleaseTimer.current = null;
    touchGesture.current = null;
    if (pointerFrame.current !== null) window.cancelAnimationFrame(pointerFrame.current);
    pointerFrame.current = null;
    pendingPointer.current = null;
    relativeMotion.current.clear();
    if (gamepadTimer.current !== null) window.clearTimeout(gamepadTimer.current);
    gamepadTimer.current = null;
    pendingGamepad.current = null;
    pendingReliableInput.current.length = 0;
    const releases = inputArbiterRef.current.releaseAll();
    for (const message of releases) sendInput(message, "system", true);
    sendInput({type: "release_all", sequence: (stateSequence.current = (stateSequence.current + 1) >>> 0)}, "system", true);
  }, [sendInput]);

  const changeScreenSettings = useCallback((next: Pick<TouchSettings, "screenMode" | "sensitivity" | "aimSensitivity" | "verticalSensitivity">) => {
    if (next.screenMode !== screenSettingsRef.current.screenMode) releaseAllInputs();
    screenSettingsRef.current = next;
    setScreenSettings(next);
  }, [releaseAllInputs]);

  const changeTapAction = useCallback((action: string) => {
    if (!bindingOptions.some(([value]) => value === action)) return;
    releaseAllInputs();
    setTapAction(action);
    try { localStorage.setItem(`nextrohub:tap-action:${gameTitle.toLowerCase()}`, action); } catch { /* Controls also work without browser storage. */ }
  }, [gameTitle, releaseAllInputs]);

  const warnInputOverflow = useCallback(() => {
    setInputQueueWarning("The PC input queue fell behind. Held controls were released; wait for the connection to recover, then continue.");
    releaseAllInputs();
    window.setTimeout(() => setInputQueueWarning(""), 5000);
  }, [releaseAllInputs]);

  const sendVirtualInput = useCallback((message: InputMessage) => {
    sendInput(message, "virtual-gamepad");
  }, [sendInput]);

  useEffect(() => {
    document.body.classList.add("player-open");
    return () => { document.body.classList.remove("player-open"); };
  }, []);

  useEffect(() => {
    const changed = () => {
      const active = document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement;
      setExpandedPlayer(Boolean(active));
      if (!active) setFullscreenNotice("");
    };
    document.addEventListener("fullscreenchange", changed);
    document.addEventListener("webkitfullscreenchange", changed);
    return () => {
      document.removeEventListener("fullscreenchange", changed);
      document.removeEventListener("webkitfullscreenchange", changed);
    };
  }, []);

  useEffect(() => {
    if (!fullscreenNotice) return;
    const timer = window.setTimeout(() => setFullscreenNotice(""), 6500);
    return () => window.clearTimeout(timer);
  }, [fullscreenNotice]);

  useEffect(() => {
    let alive = true;
    cameraSupported.current = false;
    let transportType: "webrtc" | "relay" | null = null;
    let cleanupRelayMedia: (() => void) | null = null;
    let playbackCheck: number | null = null;
    let probeInterval: number | null = null;
    let rtcFallbackTimer: number | null = null;
    let playbackReadySent = false;
    stopRef.current = false;
    offerSentRef.current = false;
    const sessionId = session.id;
    const finishFromServer = (reason: unknown, endedAt?: unknown) => {
      const alreadyStopping = stopRef.current;
      stopRef.current = true;
      if (!alreadyStopping) releaseAllInputs();
      const reportedEndedAt = typeof endedAt === "string" && Number.isFinite(Date.parse(endedAt)) ? endedAt : undefined;
      setSession(current => ({ ...current, endedAt: current.endedAt || reportedEndedAt || new Date().toISOString() }));
      setEnded(true);
      if (reason !== "player_end" || !alreadyStopping) setError(sessionEndMessage(reason));
    };
    const signal = (type: string, payload: Record<string, unknown>) => {
      if (wsRef.current?.readyState !== WebSocket.OPEN) return false;
      try { wsRef.current.send(JSON.stringify({ type, sessionId, payload })); return true; }
      catch { return false; }
    };
    const recordRouteEvent = (message: string) => {
      if (!alive) return;
      setDiagnostics(current => {
      if (current.routeEvents.at(-1)?.message === message) return current;
      const event = { at: new Date().toISOString(), message };
      return { ...current, routeReason: message, routeEvents: [...current.routeEvents, event].slice(-12) };
      });
    };
    routeEventWriterRef.current = recordRouteEvent;
    recordRouteEvent("Starting direct WebRTC negotiation");
    const sendPlaybackReady = () => {
      const channel = transportType === "relay" ? relayRef.current : wsRef.current;
      if (channel?.readyState !== WebSocket.OPEN) return false;
      try {
        channel.send(JSON.stringify({ type: "playback_ready", sessionId, payload: {} }));
        return true;
      } catch { return false; }
    };

    const clearRtcFallback = () => {
      if (rtcFallbackTimer !== null) window.clearTimeout(rtcFallbackTimer);
      rtcFallbackTimer = null;
    };
    const confirmRtcPlayback = () => {
      if (!alive || transportType !== "webrtc" || !videoRef.current || videoRef.current.readyState < 2) return;
      clearRtcFallback();
      setConnection("connected");
      setTransport("webrtc");
      setError("");
      if (!playbackReadySent && !videoRef.current.paused && videoRef.current.currentTime > 0) {
        playbackReadySent = sendPlaybackReady();
      }
      void videoRef.current.play().then(() => setAudioBlocked(false)).catch(() => setAudioBlocked(true));
    };
    function connectRelay(reason?: string) {
      if (!alive || transportType === "relay") return;
      recordRouteEvent(reason ? `${reason} Route: HTTPS relay.` : "Using HTTPS relay.");
      clearRtcFallback();
      transportType = "relay";
      setDiagnostics(current => ({ ...current, selectedPath: "HTTPS relay" }));
      setTransport("relay");
      setConnection("reconnecting");
      setError(reason || "Switching to the compatible video route…");
      setControlReady(false);
      if (probeInterval !== null) { window.clearInterval(probeInterval); probeInterval = null; }
      pendingProbes.current.clear();
      releaseAllInputs();
      inputRef.current?.close();
      inputRef.current = null;
      stateInputRef.current?.close();
      stateInputRef.current = null;
      peerRef.current?.close();
      peerRef.current = null;
      mediaRef.current.getTracks().forEach(track => track.stop());
      mediaRef.current = new MediaStream();
      pendingIce.current = [];
      const mediaScope = window as unknown as { ManagedMediaSource?: typeof MediaSource; MediaSource?: typeof MediaSource };
      const MediaSourceClass = mediaScope.ManagedMediaSource || mediaScope.MediaSource;
      const mime = "video/mp4; codecs=\"avc1.42C020, mp4a.40.2\"";
      const supported = MediaSourceClass?.isTypeSupported(mime);
      if (!supported) {
        setConnection("failed");
        setError("This browser cannot play the available game stream.");
        return;
      }
      const video = videoRef.current;
      if (!video) { setConnection("failed"); setError("Video player is unavailable."); return; }
      video.disableRemotePlayback = true;
      const parser = new Fmp4Parser();
      const mediaQueue = new RelayMediaQueue();
      let activeSource: RelayMediaSourceState | null = null;
      const isActiveSource = (state: RelayMediaSourceState) =>
        alive && !state.disposed && activeSource === state && mediaQueue.isCurrent(state.generation);
      const updateRelayMetrics = (state: RelayMediaSourceState) => {
        if (!isActiveSource(state)) return;
        const end = video.buffered.length ? video.buffered.end(video.buffered.length - 1) : null;
        const queued = mediaQueue.snapshot(state.generation, performance.now());
        setMetrics(current => ({ ...current,
          relayBufferMs: end === null ? 0 : Math.max(0, Math.round((end - video.currentTime) * 1000)),
          relayQueueBytes: queued.queueBytes,
          relayQueueAgeMs: queued.queueAgeMs,
          relayDroppedSegments: queued.droppedSegments,
        }));
      };
      const detachVideoSource = () => {
        video.onloadedmetadata = null;
        video.onloadeddata = null;
        video.onplaying = null;
        video.ontimeupdate = null;
        video.onseeked = null;
        video.pause();
        video.srcObject = null;
        video.removeAttribute("src");
        video.load();
      };
      const disposeSource = (state: RelayMediaSourceState) => {
        if (state.disposed) return;
        state.disposed = true;
        if (state.sourceOpenHandler) state.source.removeEventListener("sourceopen", state.sourceOpenHandler);
        if (state.buffer && state.updateEndHandler) state.buffer.removeEventListener("updateend", state.updateEndHandler);
        if (activeSource === state) {
          mediaQueue.clear(state.generation);
          activeSource = null;
          detachVideoSource();
        }
        if (state.buffer?.updating) {
          try { state.buffer.abort(); } catch { /* The source may already be detached. */ }
        }
        if (!state.objectUrlRevoked) {
          state.objectUrlRevoked = true;
          URL.revokeObjectURL(state.objectUrl);
        }
      };
      const confirmPlayback = (state: RelayMediaSourceState) => {
        if (!isActiveSource(state)) return;
        const hasDecodedFrame = recoverRelayPlayback(video);
        updateRelayMetrics(state);
        if (!hasDecodedFrame) return;
        if (!state.playbackConfirmed) {
          state.playbackConfirmed = true;
          recordRouteEvent("Relay video source has a decoded frame; playback is ready");
          setConnection("connected");
          setError("");
          void video.play().then(() => {
            if (isActiveSource(state)) setAudioBlocked(false);
          }).catch(() => {
            if (isActiveSource(state)) setAudioBlocked(true);
          });
        }
        if (!video.paused && video.currentTime > 0) setControlReady(true);
        updateRelayMetrics(state);
        if (!playbackReadySent && !video.paused && video.currentTime > 0) {
          playbackReadySent = sendPlaybackReady();
        }
      };
      const flush = (state: RelayMediaSourceState) => {
        const buffer = state.buffer;
        if (!isActiveSource(state) || !buffer || buffer.updating) return;
        // updateend also runs with an empty queue. Catch up after append or
        // pruning even when the old playback timestamp has no decoded frame.
        confirmPlayback(state);
        const queuedState = mediaQueue.snapshot(state.generation, performance.now());
        if (!queuedState.queueBytes) return;
        try {
          if (video.buffered.length) {
            const end = video.buffered.end(video.buffered.length - 1);
            if (end > 4 && video.buffered.start(0) < end - 3) {
              buffer.remove(0, end - 2.5); return;
            }
          }
          const queued = mediaQueue.take(state.generation);
          if (!queued) return;
          if (queued.unit.kind === "media" && !state.initAppended) throw new Error("Media arrived before the initialization segment");
          const appendBytes = new ArrayBuffer(queued.unit.bytes.byteLength);
          new Uint8Array(appendBytes).set(queued.unit.bytes);
          buffer.appendBuffer(appendBytes);
          if (queued.unit.kind === "init") {
            state.initAppended = true;
            mediaQueue.markInitAppended(state.generation);
          }
          updateRelayMetrics(state);
        } catch {
          if (isActiveSource(state)) { setError("The video stream could not be decoded on this browser."); setConnection("failed"); setControlReady(false); }
        }
      };
      const beginSource = (unit: Fmp4Unit) => {
        const previous = activeSource;
        if (previous) releaseAllInputs();
        const generation = mediaQueue.begin(unit, performance.now());
        if (previous) disposeSource(previous);
        else detachVideoSource();
        setControlReady(false);
        setConnection("reconnecting");
        setError("");
        setMetrics(current => ({ ...current, relayBufferMs: 0, relayQueueBytes: unit.bytes.byteLength,
          relayQueueAgeMs: 0, relayDroppedSegments: 0, resolution: undefined, fps: undefined }));
        recordRouteEvent("Relay video source was reinitialized; waiting for its new frame.");
        const source = new MediaSourceClass!();
        const state: RelayMediaSourceState = {
          generation, source, objectUrl: URL.createObjectURL(source), buffer: null,
          sourceOpenHandler: null, updateEndHandler: null, disposed: false,
          objectUrlRevoked: false, initAppended: false, playbackConfirmed: false,
        };
        activeSource = state;
        const onSourceOpen = () => {
          if (!isActiveSource(state) || source.readyState !== "open" || state.buffer) return;
          try {
            const buffer = source.addSourceBuffer(mime);
            state.buffer = buffer;
            buffer.mode = "segments";
            const onUpdateEnd = () => flush(state);
            state.updateEndHandler = onUpdateEnd;
            buffer.addEventListener("updateend", onUpdateEnd);
            flush(state);
          } catch {
            if (isActiveSource(state)) { setError("This browser cannot play the game video."); setConnection("failed"); setControlReady(false); }
          }
        };
        state.sourceOpenHandler = onSourceOpen;
        source.addEventListener("sourceopen", onSourceOpen, { once: true });
        video.onloadedmetadata = () => confirmPlayback(state);
        video.onloadeddata = () => confirmPlayback(state);
        video.onplaying = () => confirmPlayback(state);
        video.ontimeupdate = () => confirmPlayback(state);
        video.onseeked = () => confirmPlayback(state);
        video.src = state.objectUrl;
        cleanupRelayMedia = () => {
          const current = activeSource;
          if (current) disposeSource(current);
        };
        updateRelayMetrics(state);
      };
      const enqueueMedia = (unit: Fmp4Unit) => {
        const state = activeSource;
        if (!state || !isActiveSource(state) || unit.kind !== "media") return;
        const result = mediaQueue.enqueue(state.generation, unit, performance.now());
        if (!result.accepted) return;
        if (result.shouldClose) { socket.close(1013, "Relay video backlog exceeded safe recovery limit"); return; }
        updateRelayMetrics(state);
        flush(state);
      };
      playbackCheck = window.setInterval(() => {
        if (activeSource) confirmPlayback(activeSource);
      }, 100);
      const socket = new WebSocket(wsUrl(`/ws/relay/player?sessionId=${encodeURIComponent(sessionId)}&profile=${playMode}`));
      socket.binaryType = "arraybuffer";
      relayRef.current = socket;
      socket.onopen = () => {
        setDiagnostics(current => ({ ...current, signal: "relay open" }));
        probeInterval = window.setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 16_000) return;
          const id = ++probeCounter.current;
          pendingProbes.current.set(id, performance.now());
          while (pendingProbes.current.size > 4) pendingProbes.current.delete(pendingProbes.current.keys().next().value!);
          socket.send(JSON.stringify({ type: "probe", id }));
        }, 2000);
        flushReliableRef.current();
        const video = videoRef.current;
        if (!playbackReadySent && video && !video.paused && video.currentTime > 0) playbackReadySent = sendPlaybackReady();
      };
      socket.onmessage = event => {
        if (!alive) return;
        if (event.data instanceof ArrayBuffer) {
          try {
            for (const unit of parser.push(new Uint8Array(event.data))) {
              if (unit.kind === "init") beginSource(unit);
              else enqueueMedia(unit);
            }
          }
          catch { socket.close(1003, "Invalid fragmented MP4 stream"); setError("The relay sent an incomplete game video segment."); setConnection("failed"); setControlReady(false); }
          return;
        }
        let message: Signal;
        try { message = JSON.parse(event.data) as Signal; } catch { return; }
        if (message.type === "probe_ack" && typeof message.id === "number") {
          const sentAt = pendingProbes.current.get(message.id);
          if (sentAt !== undefined) {
            pendingProbes.current.delete(message.id);
            setMetrics(current => ({ ...current, relayRttMs: Math.round(performance.now() - sentAt) }));
          }
          return;
        }
        if (message.sessionId !== sessionId) return;
        if (message.type === "relay_ready") setControlReady(true);
        if (message.type === "relay_gap") setMetrics(current => ({ ...current, relayDroppedSegments: (current.relayDroppedSegments || 0) + (Number(message.payload?.dropped) || 0) }));
        if (message.type === "session_status") {
          updateBuildDiagnostics(message.payload || {});
          const status = message.payload?.status;
          if (typeof status === "string") {
            setSession(current => ({ ...current, ...message.payload, status }));
            if (terminalStatuses.has(status.toUpperCase())) finishFromServer(message.payload?.reason, message.payload?.endedAt);
          }
        }
        if (message.type === "stop") finishFromServer(message.payload?.reason, message.payload?.endedAt);
      };
      socket.onclose = () => {
        if (probeInterval !== null) { window.clearInterval(probeInterval); probeInterval = null; }
        pendingProbes.current.clear();
        if (alive && !stopRef.current) { setControlReady(false); setConnection("failed"); setError("The video relay disconnected. Please retry the session."); }
      };
      socket.onerror = () => { if (alive && !stopRef.current) setError("The video relay could not connect."); };
    }
    function fallbackToRelay(reason: string) {
      if (!alive || stopRef.current || transportType === "relay") return;
      connectRelay(reason);
    }

    async function connect() {
      transportType = "webrtc";
      setTransport("webrtc");
      try {
        const config = await api<{ iceServers: RTCIceServer[]; iceTransportPolicy?: RTCIceTransportPolicy }>("/rtc/config");
        if (!alive) return;
        const peer = new RTCPeerConnection({ iceServers: config.iceServers || [],
          iceTransportPolicy: config.iceTransportPolicy || "all" });
        peerRef.current = peer;
        recordRouteEvent("Peer connection created; gathering a route");
        const videoTransceiver = peer.addTransceiver("video", { direction: "recvonly" });
        peer.addTransceiver("audio", { direction: "recvonly" });
        // Press and release events must both arrive; losing either makes a tap
        // fail or leaves a key held on the host.
        const input = peer.createDataChannel("input", { ordered: true });
        inputRef.current = input;
        input.bufferedAmountLowThreshold = 16_000;
        input.onbufferedamountlow = () => flushReliableRef.current();
        input.onopen = () => {
          if (!alive) return;
          setControlReady(true);
          flushReliableRef.current();
          probeInterval = window.setInterval(() => {
            if (input.readyState !== "open") return;
            const id = ++probeCounter.current;
            pendingProbes.current.set(id, performance.now());
            while (pendingProbes.current.size > 4) pendingProbes.current.delete(pendingProbes.current.keys().next().value!);
            input.send(JSON.stringify({ type: "probe", id }));
          }, 2000);
        };
        input.onclose = () => {
          if (alive) setControlReady(false);
          flushReliableRef.current();
        };
        input.onmessage = event => {
          try {
            const message = JSON.parse(String(event.data)) as { type?: string; id?: number; bitrateMbps?: number; adaptive?: boolean; reason?: string; cameraCumulative?: boolean };
            if (message.type === "quality_status" && typeof message.bitrateMbps === "number" && Number.isFinite(message.bitrateMbps) && message.bitrateMbps > 0 && message.bitrateMbps <= 16) {
              setEncoderQuality({ bitrateMbps: message.bitrateMbps, adaptive: message.adaptive === true, reason: typeof message.reason === "string" ? message.reason.slice(0,160) : "Automatic quality" });
              return;
            }
            if (message.type === "input_overflow") { warnInputOverflow(); return; }
            if (message.type !== "probe_ack" || typeof message.id !== "number") return;
            if (message.cameraCumulative === true && !cameraSupported.current) {
              cameraSupported.current = true;
              relativeMotion.current.clear();
            }
            const sentAt = pendingProbes.current.get(message.id);
            if (sentAt === undefined) return;
            pendingProbes.current.delete(message.id);
            setMetrics(current => ({ ...current, inputRttMs: Math.round(performance.now() - sentAt) }));
          } catch { /* Non-probe channel messages are ignored. */ }
        };
        const stateInput = peer.createDataChannel("state", { ordered: false, maxRetransmits: 0 });
        stateInputRef.current = stateInput;
        stateInput.bufferedAmountLowThreshold = 8_000;
        stateInput.onclose = () => { if (stateInputRef.current === stateInput) stateInputRef.current = null; };
        peer.ontrack = event => {
          if (!alive) return;
          // A/V synchronization uses the larger receiver target, so tune both
          // tracks. Changing only video can leave it waiting on buffered audio.
          const receiver = event.receiver as unknown as { jitterBufferTarget?: number | null; playoutDelayHint?: number };
          try { if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 20;
            else if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = 0.02;
          } catch { /* Browser-managed default remains supported. */ }
          const media = mediaRef.current;
          if (!media.getTracks().some(track => track.id === event.track.id)) media.addTrack(event.track);
          if (videoRef.current) {
            videoRef.current.onloadeddata = confirmRtcPlayback;
            videoRef.current.onplaying = confirmRtcPlayback;
            videoRef.current.ontimeupdate = confirmRtcPlayback;
            videoRef.current.srcObject = media;
            void videoRef.current.play().then(confirmRtcPlayback).catch(() => setAudioBlocked(true));
          }
        };
        peer.onicecandidate = event => {
          if (event.candidate) {
            signal("ice", { candidate: event.candidate.candidate, sdpMid: event.candidate.sdpMid, sdpMLineIndex: event.candidate.sdpMLineIndex });
            setDiagnostics(current => ({ ...current, localIce: current.localIce + 1 }));
          }
        };
        peer.oniceconnectionstatechange = () => {
          setDiagnostics(current => ({ ...current, ice: peer.iceConnectionState }));
          recordRouteEvent(`ICE ${peer.iceConnectionState}`);
        };
        peer.onicegatheringstatechange = () => recordRouteEvent(`ICE gathering ${peer.iceGatheringState}`);
        peer.onconnectionstatechange = () => {
          if (!alive) return;
          setDiagnostics(current => ({ ...current, peer: peer.connectionState }));
          recordRouteEvent(`Peer ${peer.connectionState}`);
          if (peer.connectionState === "connected") confirmRtcPlayback();
          if (peer.connectionState === "disconnected") {
            setConnection("reconnecting");
            clearRtcFallback();
            rtcFallbackTimer = window.setTimeout(() => fallbackToRelay("Direct game video lost connection; switching to relay."), 5000);
          }
          if (peer.connectionState === "failed") fallbackToRelay("Direct game video is unavailable; switching to relay.");
        };

        const ws = new WebSocket(wsUrl(`/ws/player?sessionId=${encodeURIComponent(sessionId)}`));
        wsRef.current = ws;
        const sendOffer = async () => {
          if (offerSentRef.current || ws.readyState !== WebSocket.OPEN) return;
          offerSentRef.current = true;
          try {
            const offer = await peer.createOffer();
            await peer.setLocalDescription(offer);
            if (offer.sdp) {
              signal("offer", { sdp: offer.sdp, streamProfile: playMode });
              clearRtcFallback();
          rtcFallbackTimer = window.setTimeout(() => fallbackToRelay("Direct stream did not start in time; switching to relay."), 12000);
              recordRouteEvent("Offer sent; waiting for an answer and inbound video");
            }
          } catch { offerSentRef.current = false; fallbackToRelay("Direct stream could not start; switching to relay."); }
        };
        offerRef.current = sendOffer;
        ws.onopen = () => {
          setDiagnostics(current => ({ ...current, signal: "open" }));
          recordRouteEvent("Signalling connected");
          const video = videoRef.current;
          if (!playbackReadySent && video && !video.paused && video.currentTime > 0) playbackReadySent = sendPlaybackReady();
          if (["GAME_LAUNCHED", "PLAYER_CONNECTED", "ACTIVE"].includes(initialSession.status.toUpperCase())) void sendOffer();
        };
        ws.onmessage = async event => {
          let message: Signal;
          try { message = JSON.parse(event.data) as Signal; } catch { return; }
          if (message.sessionId && message.sessionId !== sessionId) return;
          if (message.type === "transport_failed") {
            fallbackToRelay(message.payload?.reason === "game_capture_surface_changed"
              ? "The game changed its window or resolution; recovering video through relay."
              : "Direct stream is unavailable on this network; switching to relay.");
            return;
          }
          if (message.type === "input_warning") { warnInputOverflow(); return; }
          if (message.type === "answer" && typeof message.payload?.sdp === "string") {
            try {
              await peer.setRemoteDescription({ type: "answer", sdp: message.payload.sdp });
              setDiagnostics(current => ({ ...current, answer: true }));
              recordRouteEvent("Remote answer received; waiting for ICE route and media");
              for (const candidate of pendingIce.current.splice(0)) await peer.addIceCandidate(candidate);
            } catch { fallbackToRelay("The direct stream could not connect; switching to relay."); }
          }
          if (message.type === "ice" && typeof message.payload?.candidate === "string") {
            setDiagnostics(current => ({ ...current, remoteIce: current.remoteIce + 1 }));
            const candidate: RTCIceCandidateInit = { candidate: message.payload.candidate, sdpMid: message.payload.sdpMid as string | null | undefined, sdpMLineIndex: message.payload.sdpMLineIndex as number | null | undefined };
            if (peer.remoteDescription) void peer.addIceCandidate(candidate).catch(() => {});
            else pendingIce.current.push(candidate);
          }
          if (message.type === "session_status" || message.type === "status") {
            const payload = message.payload || {};
            updateBuildDiagnostics(payload);
            const nextStatus = typeof payload.status === "string" ? payload.status : undefined;
            if (nextStatus) {
              setSession(current => ({ ...current, ...payload, status: nextStatus }));
              if (["GAME_LAUNCHED", "PLAYER_CONNECTED", "ACTIVE"].includes(nextStatus.toUpperCase())) void sendOffer();
              if (terminalStatuses.has(nextStatus.toUpperCase())) finishFromServer(payload.reason, payload.endedAt);
            }
          }
          if (message.type === "stop") finishFromServer(message.payload?.reason, message.payload?.endedAt);
        };
        ws.onerror = () => { if (alive) fallbackToRelay("Direct signalling is unavailable; trying relay."); };
        ws.onclose = event => {
          setDiagnostics(current => ({ ...current, signal: `closed ${event.code}` }));
          // Signalling is only needed to negotiate a peer. A working media
          // connection survives a temporary signaling-server restart; don't
          // tear it down and downgrade to the higher-latency HTTPS relay.
          if (alive && !stopRef.current && !terminalStatuses.has(session.status.toUpperCase()) &&
            transportType === "webrtc" && peer.connectionState !== "connected") {
            fallbackToRelay("Direct signalling disconnected; switching to relay.");
          }
        };
      } catch (cause) {
        if (alive) fallbackToRelay(cause instanceof Error ? "Direct stream setup failed; switching to relay." : "Direct stream setup failed; switching to relay.");
      }
    }
    if (typeof RTCPeerConnection === "function") void connect();
    else connectRelay("Using the browser-compatible stream route.");
    return () => {
      alive = false;
      clearRtcFallback();
      stopRef.current = true;
      offerRef.current = null;
      if (routeEventWriterRef.current === recordRouteEvent) routeEventWriterRef.current = () => {};
      if (gamepadTimer.current !== null) window.clearTimeout(gamepadTimer.current);
      gamepadTimer.current = null;
      if (pointerFrame.current !== null) window.cancelAnimationFrame(pointerFrame.current);
      pointerFrame.current = null;
      pendingPointer.current = null;
      relativeMotion.current.clear();
      if (touchReleaseTimer.current !== null) window.clearTimeout(touchReleaseTimer.current);
      touchReleaseTimer.current = null;
      if (touchHoldTimer.current !== null) window.clearTimeout(touchHoldTimer.current);
      touchHoldTimer.current = null;
      if (reliableFlushTimer.current !== null) window.clearTimeout(reliableFlushTimer.current);
      reliableFlushTimer.current = null;
      pendingReliableInput.current.length = 0;
      releaseAllInputs();
      // Page/account changes must end the old reservation, even when the UI
      // unmounts without the explicit End button. The server watchdog/log-out
      // finalizer remains authoritative if the browser cannot send this.
      if (!terminalStatuses.has(initialSession.status.toUpperCase())) {
        void fetch(`${API_URL}/sessions/${encodeURIComponent(sessionId)}/end`, {
          method: "POST", credentials: "include", keepalive: true,
        }).catch(() => {});
      }
      inputRef.current?.close();
      stateInputRef.current?.close();
      inputRef.current = null;
      stateInputRef.current = null;
      peerRef.current?.close();
      wsRef.current?.close();
      relayRef.current?.close();
      cleanupRelayMedia?.();
      cleanupRelayMedia = null;
      if (videoRef.current) {
        videoRef.current.onloadeddata = null;
        videoRef.current.onplaying = null;
        videoRef.current.ontimeupdate = null;
      }
      if (playbackCheck !== null) window.clearInterval(playbackCheck);
      if (probeInterval !== null) window.clearInterval(probeInterval);
      pendingProbes.current.clear();
      mediaRef.current.getTracks().forEach(track => track.stop());
      mediaRef.current = new MediaStream();
    };
    // The signalling connection must live for exactly this reserved session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSession.id, updateBuildDiagnostics, sendInput, releaseAllInputs, warnInputOverflow]);

  useEffect(() => {
    const interval = window.setInterval(async () => {
      try {
        const result = await api<{ session: Session }>(`/sessions/${session.id}`);
        setSession(result.session);
        const video = videoRef.current;
        if (["GAME_LAUNCHED", "PLAYER_CONNECTED"].includes(result.session.status.toUpperCase()) && video && !video.paused && video.currentTime > 0) {
          const channel = relayRef.current?.readyState === WebSocket.OPEN ? relayRef.current : wsRef.current;
          if (channel?.readyState === WebSocket.OPEN) channel.send(JSON.stringify({ type: "playback_ready", sessionId: session.id, payload: {} }));
        }
        if (terminalStatuses.has(result.session.status.toUpperCase())) {
          const alreadyStopping = stopRef.current;
          stopRef.current = true;
          if (!alreadyStopping) releaseAllInputs();
          setEnded(true);
          setSession(current => ({ ...current, endedAt: current.endedAt || result.session.endedAt || new Date().toISOString() }));
          if (result.session.reason !== "player_end" || !alreadyStopping) setError(sessionEndMessage(result.session.reason));
        }
      } catch { /* WebSocket remains the primary status source. */ }
    }, 5000);
    return () => window.clearInterval(interval);
  }, [session.id, releaseAllInputs]);

  useEffect(() => {
    const endOnPageHide = () => {
      releaseAllInputs();
      if (!stopRef.current) void fetch(`${API_URL}/sessions/${encodeURIComponent(session.id)}/end`, {
        method: "POST", credentials: "include", keepalive: true,
      }).catch(() => {});
    };
    window.addEventListener("pagehide", endOnPageHide);
    return () => window.removeEventListener("pagehide", endOnPageHide);
  }, [session.id, releaseAllInputs]);

  useEffect(() => {
    if (["GAME_LAUNCHED", "PLAYER_CONNECTED", "ACTIVE"].includes(session.status.toUpperCase())) void offerRef.current?.();
  }, [session.status]);

  useEffect(() => {
    const updateElapsed = () => setElapsedSeconds(elapsedSessionSeconds(session.startedAt, Date.now(), session.endedAt) ?? 0);
    updateElapsed();
    if (session.endedAt) return;
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [session.startedAt, session.endedAt]);

  useEffect(() => {
    let previousLost = 0;
    let previousReceived = 0;
    let previousVideo: { id: string; timestamp: number; bytesReceived: number } | null = null;
    let previousBuffer: { id: string; emitted: number; delay: number; minimumDelay: number; framesDecoded: number; decodeTime: number; framesDropped: number } | null = null;
    let active = true;
    let collecting = false;
    let lastSelectedPath = "";
    let inboundVideoSeen = false;
    const collectStats = async () => {
      if (!active || collecting) return;
      const peer = peerRef.current;
      if (!peer) return;
      collecting = true;
      let stats: RTCStatsReport;
      try { stats = await peer.getStats(); }
      catch { collecting = false; return; }
      if (!active || peerRef.current !== peer) { collecting = false; return; }
      const next: Metrics = {};
      let sampleMs = 0;
      const reports = [...stats.values()];
      const byId = new Map(reports.map(report => [report.id, report as unknown as Record<string, unknown>]));
      const transportStats = reports.find(report => report.type === "transport" &&
        typeof (report as unknown as Record<string, unknown>).selectedCandidatePairId === "string") as RTCStats | undefined;
      const selectedPairId = (transportStats as unknown as Record<string, unknown> | undefined)?.selectedCandidatePairId;
      const rawPairs = reports.filter(report => report.type === "candidate-pair");
      const candidatePairs = rawPairs.map(report => {
        const value = report as unknown as Record<string, unknown>;
        const local = byId.get(String(value.localCandidateId));
        const remote = byId.get(String(value.remoteCandidateId));
        const localType = typeof local?.candidateType === "string" ? local.candidateType : "?";
        const remoteType = typeof remote?.candidateType === "string" ? remote.candidateType : "?";
        const selected = (typeof selectedPairId === "string" && report.id === selectedPairId) || value.selected === true;
        return {
          state: typeof value.state === "string" ? value.state : "unknown",
          selected,
          nominated: value.nominated === true,
          localType,
          remoteType,
          ...(typeof value.currentRoundTripTime === "number" ? { rttMs: Math.round(value.currentRoundTripTime * 1000) } : {}),
        } satisfies CandidatePairSummary;
      }).sort((left, right) => Number(right.selected) - Number(left.selected) || Number(right.nominated) - Number(left.nominated)).slice(0, 6);
      const pair = reports.find(report => report.type === "candidate-pair" &&
        ((typeof selectedPairId === "string" && report.id === selectedPairId) ||
          (report as unknown as Record<string, unknown>).selected === true)) ??
        reports.find(report => report.type === "candidate-pair" &&
          (report as unknown as Record<string, unknown>).state === "succeeded" &&
          (report as unknown as Record<string, unknown>).nominated === true);
      if (pair) {
        const value = pair as unknown as Record<string, unknown>;
        if (typeof value.currentRoundTripTime === "number") next.rttMs = Math.round(value.currentRoundTripTime * 1000);
        const local = byId.get(String(value.localCandidateId));
        const remote = byId.get(String(value.remoteCandidateId));
        const localType = typeof local?.candidateType === "string" ? local.candidateType : "?";
        const remoteType = typeof remote?.candidateType === "string" ? remote.candidateType : "?";
        const pairName = `${localType} ↔ ${remoteType}`;
        const selectedPath = localType === "relay" || remoteType === "relay" ? `${pairName} (TURN relay)` : pairName;
        next.networkPath = selectedPath;
        if (selectedPath !== lastSelectedPath) {
          lastSelectedPath = selectedPath;
          routeEventWriterRef.current(`Candidate route selected: ${selectedPath}`);
        }
      }
      const inbound = reports.find(report => report.type === "inbound-rtp" &&
        ((report as unknown as Record<string, unknown>).kind === "video" || (report as unknown as Record<string, unknown>).mediaType === "video"));
      let inboundVideo: InboundVideoSummary | null = null;
      if (inbound) {
        const value = inbound as unknown as Record<string, unknown>;
        if (typeof value.frameWidth === "number" && typeof value.frameHeight === "number") next.resolution = `${value.frameWidth}×${value.frameHeight}`;
        if (typeof value.framesPerSecond === "number") next.fps = Math.round(value.framesPerSecond);
        if (typeof value.jitter === "number") next.jitterMs = Math.round(value.jitter * 1000);
        const lost = Number(value.packetsLost || 0), received = Number(value.packetsReceived || 0);
        inboundVideo = { packetsReceived: received, bytesReceived: Number(value.bytesReceived || 0), framesDecoded: Number(value.framesDecoded || 0), packetsLost: lost };
        if (received > 0 && !inboundVideoSeen) {
          inboundVideoSeen = true;
          routeEventWriterRef.current("Inbound video packets received");
        }
        const lostDelta = lost >= previousLost ? lost - previousLost : lost;
        const receivedDelta = received >= previousReceived ? received - previousReceived : received;
        const packetDelta = lostDelta + receivedDelta;
        if (packetDelta > 0) next.packetLoss = Math.round((lostDelta / packetDelta) * 1000) / 10;
        previousLost = lost; previousReceived = received;
        const emitted = Number(value.jitterBufferEmittedCount || 0);
        const delay = Number(value.jitterBufferDelay || 0);
        const minimumDelay = Number(value.jitterBufferMinimumDelay || 0);
        const framesDecoded = Number(value.framesDecoded || 0);
        const decodeTime = Number(value.totalDecodeTime || 0);
        const framesDropped = Number(value.framesDropped || 0);
        if (previousBuffer && previousBuffer.id === inbound.id) {
          const emittedDelta = emitted - previousBuffer.emitted;
          if (emittedDelta > 0) {
            next.jitterBufferAverageMs = Math.max(0, Math.round((delay - previousBuffer.delay) / emittedDelta * 1000));
            next.jitterBufferMinimumMs = Math.max(0, Math.round((minimumDelay - previousBuffer.minimumDelay) / emittedDelta * 1000));
          }
          const decodedDelta = framesDecoded - previousBuffer.framesDecoded;
          if (decodedDelta > 0) next.decodeMs = Math.round((decodeTime - previousBuffer.decodeTime) / decodedDelta * 1000 * 10) / 10;
          next.droppedFrames = Math.max(0, framesDropped - previousBuffer.framesDropped);
        }
        previousBuffer = { id: inbound.id, emitted, delay, minimumDelay, framesDecoded, decodeTime, framesDropped };
        const timestamp = inbound.timestamp;
        const bytesReceived = Number(value.bytesReceived || 0);
        if (previousVideo && previousVideo.id === inbound.id && timestamp > previousVideo.timestamp && bytesReceived >= previousVideo.bytesReceived) {
          sampleMs = timestamp - previousVideo.timestamp;
          next.bitrateMbps = Math.round((bytesReceived - previousVideo.bytesReceived) * 8 /
            ((timestamp - previousVideo.timestamp) * 1000) * 100) / 100;
        }
        previousVideo = { id: inbound.id, timestamp, bytesReceived };
      }
      setMetrics(current => ({ ...current, ...next,
        resolution: next.resolution || current.resolution,
        fps: next.fps || current.fps,
      }));
      const feedback = streamQualityFeedback(next, qualityPreferenceRef.current, sampleMs);
      const channel = inputRef.current;
      if (feedback && peer.connectionState === "connected" && channel?.readyState === "open" && channel.bufferedAmount < 4096 && !videoRef.current?.paused && document.visibilityState === "visible") {
        try { channel.send(JSON.stringify(feedback)); } catch { /* A channel may close between the readiness check and send. */ }
      }
      const at = new Date().toISOString();
      const bufferTarget = receiverBufferTarget(next.jitterMs, next.packetLoss);
      for (const trackReceiver of peer.getReceivers()) {
        const receiver = trackReceiver as unknown as { jitterBufferTarget?: number | null; playoutDelayHint?: number };
        try {
          if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = bufferTarget;
          else if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = bufferTarget / 1000;
        } catch { /* Unsupported hints leave the browser in control. */ }
      }
      const selectedPath = next.networkPath || (lastSelectedPath || null);
      const sample: RouteStatsSample = { at, peer: peer.connectionState, ice: peer.iceConnectionState, selectedPath, candidatePairs, inboundVideo };
      setDiagnostics(current => ({ ...current, selectedPath, candidatePairs, inboundVideo, lastStatsAt: at, samples: [...current.samples, sample].slice(-12) }));
      collecting = false;
    };
    const interval = window.setInterval(() => { void collectStats(); }, 2000);
    void collectStats();
    return () => { active = false; window.clearInterval(interval); };
  }, []);

  // Read the decoded track itself so iOS relay playback reports the same
  // resolution and real displayed frame rate as the WebRTC path.
  useEffect(() => {
    const video = videoRef.current as (HTMLVideoElement & {
      requestVideoFrameCallback?: (callback: (now: number) => void) => number;
      cancelVideoFrameCallback?: (handle: number) => void;
    }) | null;
    if (!video) return;
    let active = true;
    let callbackId: number | undefined;
    let frames = 0;
    let windowStart = 0;
    const reportResolution = () => {
      if (!video.videoWidth || !video.videoHeight) return;
      setMetrics(current => ({ ...current, resolution: `${video.videoWidth}×${video.videoHeight}` }));
    };
    const onFrame = (now: number) => {
      if (!active) return;
      frames += 1;
      if (!windowStart) windowStart = now;
      else if (now - windowStart >= 1000) {
        const fps = Math.round(frames * 1000 / (now - windowStart));
        reportResolution();
        setMetrics(current => ({ ...current, fps }));
        frames = 0;
        windowStart = now;
      }
      callbackId = video.requestVideoFrameCallback?.(onFrame);
    };
    video.addEventListener("loadedmetadata", reportResolution);
    video.addEventListener("resize", reportResolution);
    reportResolution();
    callbackId = video.requestVideoFrameCallback?.(onFrame);
    return () => {
      active = false;
      video.removeEventListener("loadedmetadata", reportResolution);
      video.removeEventListener("resize", reportResolution);
      if (callbackId !== undefined) video.cancelVideoFrameCallback?.(callbackId);
    };
  }, []);

  useEffect(() => {
    let frame = 0;
    let lastSent = 0;
    const poll = (now: number) => {
      const pad = navigator.getGamepads?.().find(Boolean) || null;
      if (pad && !gamepadWasConnected.current && playMode === "pc") setTouchShown(false);
      if (!pad && gamepadWasConnected.current) { sendInput(gamepadMessage([], []), "physical-gamepad"); previousPad.current = ""; }
      gamepadWasConnected.current = Boolean(pad);
      setGamepadName(current => current === (pad?.id || "") ? current : (pad?.id || ""));
      if (pad && now - lastSent >= 33) {
        const message = gamepadMessage(pad.axes, pad.buttons.map(button => button.value));
        const serialized = JSON.stringify(message);
        // A held right stick needs repeated mouse movement on hosts using the
        // keyboard/mouse fallback instead of an Xbox virtual controller.
        if (serialized !== previousPad.current || (message.type === "gamepad" &&
          (Math.abs(message.axes[2]) > 0.08 || Math.abs(message.axes[3]) > 0.08))) {
          sendInput(message, "physical-gamepad"); previousPad.current = serialized;
        }
        lastSent = now;
      }
      frame = requestAnimationFrame(poll);
    };
    frame = requestAnimationFrame(poll);
    return () => cancelAnimationFrame(frame);
  }, [playMode, sendInput]);

  useEffect(() => {
    const isUiTarget = (target: EventTarget | null) => target instanceof HTMLElement &&
      Boolean(target.closest("button, a, input, textarea, select, [role='button'], [contenteditable='true']"));
    const down = (event: KeyboardEvent) => {
      if (playMode !== "pc" || event.repeat || showExitConfirm || isUiTarget(event.target)) return;
      if (event.code === "Escape" && (document.pointerLockElement === videoRef.current || Boolean(document.fullscreenElement))) return;
      event.preventDefault();
      if (!keysDown.current.has(event.code)) { keysDown.current.add(event.code); sendInput({ type: "key", code: event.code, down: true }, "pc-keyboard"); }
    };
    const up = (event: KeyboardEvent) => {
      if (playMode !== "pc" || !keysDown.current.has(event.code)) return;
      event.preventDefault();
      keysDown.current.delete(event.code);
      sendInput({ type: "key", code: event.code, down: false }, "pc-keyboard");
    };
    const release = () => {
      for (const code of keysDown.current) sendInput({ type: "key", code, down: false }, "pc-keyboard");
      keysDown.current.clear();
      releaseAllInputs();
    };
    const visibility = () => { if (document.visibilityState === "hidden") release(); };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", visibility);
    return () => { release(); window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", release); document.removeEventListener("visibilitychange", visibility); };
  }, [playMode, sendInput, releaseAllInputs, showExitConfirm]);

  async function endSession() {
    stopRef.current = true;
    setShowExitConfirm(false);
    releaseAllInputs();
    try { const result = await post<{ session: Session }>(`/sessions/${session.id}/end`); setSession(result.session); }
    catch { sendInput({ type: "stop" }); /* Ask the host to stop if the API is unreachable. */ }
    setSession(current => ({ ...current, endedAt: current.endedAt || new Date().toISOString() }));
    peerRef.current?.close(); wsRef.current?.close(); relayRef.current?.close(); setEnded(true);
  }

  async function switchHost() { await endSession(); onSwitchHost(); }

  async function enterFullscreen() {
    const shell = stageRef.current;
    if (!shell) return;
    const result = await togglePlayerFullscreen(shell, document, expandedPlayer);
    setExpandedPlayer(result !== "off");
    setFullscreenNotice(result === "expanded" ? "Expanded player is on. For a view without browser bars on iPhone, add P2Playr to your Home Screen." : "");
    if (result === "native") {
      const orientation = screen.orientation as ScreenOrientation & { lock?: (mode: string) => Promise<void> };
      if (typeof orientation?.lock === "function") await orientation.lock("landscape").catch(() => {});
    }
  }

  function mouseMove(event: React.MouseEvent<HTMLVideoElement>) {
    if (playMode !== "pc") return;
    if (document.pointerLockElement === videoRef.current) sendInput({ type: "pointer", dx: event.movementX, dy: event.movementY }, "pc-pointer");
    else {
      const point = pointToVideo(event.clientX, event.clientY, videoGeometryRef.current ?? videoGeometry(
        { left: 0, top: 0, width: 0, height: 0 }, 0, 0, videoFit,
      ), videoFit);
      if (point) sendInput({ type: "pointer", dx: 0, dy: 0, ...point }, "pc-pointer");
    }
  }

  function toggleMouseCapture() {
    const video = videoRef.current;
    if (!video) return;
    if (document.pointerLockElement === video) {
      document.exitPointerLock?.();
      return;
    }
    video.focus({ preventScroll: true });
    setPointerLockNotice("");
    try {
      void Promise.resolve(video.requestPointerLock?.()).catch(() => {
        setPointerLockNotice("Mouse capture was blocked. Click the game picture to aim without capture.");
      });
    } catch {
      setPointerLockNotice("Mouse capture was blocked. Click the game picture to aim without capture.");
    }
  }

  function pointAt(clientX: number, clientY: number) {
    const geometry = videoGeometryRef.current;
    return geometry ? pointToVideo(clientX, clientY, geometry, videoFit) : null;
  }

  function pressTapAction(point?: { x: number; y: number }) {
    const bit = tapAction === "MouseLeft" ? 1 : tapAction === "MouseRight" ? 2 : tapAction === "MouseMiddle" ? 4 : 0;
    if (bit) sendInput({ type: "mouse", dx: 0, dy: 0, ...(point || {}), buttons: bit }, "touch-action");
    else if (tapAction !== "None") sendInput({ type: "key", code: tapAction, down: true }, "touch-action");
  }

  function releaseTapAction() {
    if (tapAction === "MouseLeft" || tapAction === "MouseRight" || tapAction === "MouseMiddle") sendInput({ type: "mouse", dx: 0, dy: 0, buttons: 0 }, "touch-action");
    else if (tapAction !== "None") sendInput({ type: "key", code: tapAction, down: false }, "touch-action");
  }

  const quality = connection === "connected"
    ? (transport === "relay" ? "Relay" : connectionLabel(metrics.rttMs, metrics.packetLoss))
    : connection === "reconnecting" ? "Reconnecting" : connection === "failed" ? "Disconnected" : "Connecting";
  const showLoading = !ended && connection !== "connected";
  const controlArea = displayInfo?.geometry.controls;
  const overlayStyle: CSSProperties | undefined = controlArea && displayInfo ? {
    left: controlArea.left - displayInfo.stageLeft,
    top: controlArea.top - displayInfo.stageTop,
    width: controlArea.width,
    height: controlArea.height,
  } : undefined;
  const displaySize = displayInfo ? `${Math.round(displayInfo.stageWidth)}×${Math.round(displayInfo.stageHeight)} CSS px` : "Measuring…";
  const gameAreaSize = controlArea ? `${Math.round(controlArea.width)}×${Math.round(controlArea.height)} CSS px` : "Measuring…";
  const webBuildId = process.env.NEXT_PUBLIC_P2PLAY_BUILD_ID || "local/unknown";
  const displayReport = JSON.stringify({
    capturedAt: new Date().toISOString(),
    builds: { web: webBuildId, api: apiBuild, host: hostBuild },
    visualViewport: displayInfo?.visualViewport ?? null,
    layoutViewport: displayInfo?.layoutViewport ?? null,
    stageRect: displayInfo?.stageRect ?? null,
    videoRect: displayInfo?.videoRect ?? null,
    intrinsicVideo: displayInfo?.intrinsicVideo ?? null,
    renderedGamePictureRect: displayInfo?.geometry.image ?? null,
    visibleGamePictureRect: displayInfo?.geometry.controls ?? null,
    safeArea: displayInfo?.safeArea ?? null,
    stageStyle: displayInfo?.stageStyle ?? null,
    videoStyle: displayInfo?.videoStyle ?? null,
    ancestorContainingBlocks: displayInfo?.ancestors ?? [],
    screen: displayInfo?.screen ?? null,
    fit: videoFit === "contain" ? "fit" : "fill/cropped",
    fullscreen: displayInfo?.fullscreen ?? false,
    fullscreenElement: displayInfo?.fullscreenElement ?? null,
    transport,
    inputReady: controlReady,
    connection: diagnostics,
    stats: metrics,
    videoPlayback: videoRef.current ? {
      readyState: videoRef.current.readyState,
      networkState: videoRef.current.networkState,
      paused: videoRef.current.paused,
      currentTime: videoRef.current.currentTime,
    } : null,
  }, null, 2);

  async function copyDisplayReport() {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(displayReport);
      else {
        const field = document.createElement("textarea");
        field.value = displayReport;
        field.style.position = "fixed";
        field.style.opacity = "0";
        document.body.appendChild(field);
        field.select();
        const copied = document.execCommand("copy");
        field.remove();
        if (!copied) throw new Error("Clipboard unavailable");
      }
      setReportCopied(true);
      setReportCopyFailed(false);
      window.setTimeout(() => setReportCopied(false), 1800);
    } catch {
      setReportCopied(false);
      setReportCopyFailed(true);
      window.setTimeout(() => setReportCopyFailed(false), 2500);
    }
  }

  if (typeof document === "undefined") return null;
  return createPortal(<div className={`player-shell ${expandedPlayer ? "is-expanded" : ""} ${playMode === "phone" ? "is-phone-mode" : "is-pc-mode"}`} ref={stageRef}
    onContextMenuCapture={event => { if (!(event.target instanceof Element) || !event.target.closest("input,textarea,select,[contenteditable='true']")) event.preventDefault(); }}
    onDragStart={event => { if (!(event.target instanceof Element) || !event.target.closest("input,textarea,[contenteditable='true']")) event.preventDefault(); }}>
    <div ref={safeAreaRef} className="safe-area-probe" aria-hidden="true" />
    {fullscreenNotice && <div className="fullscreen-notice" role="status">{fullscreenNotice}</div>}
    <div className="player-video-wrap">
      <video ref={videoRef} autoPlay playsInline draggable={false} tabIndex={0} aria-label={playMode === "pc" ? "Game stream. Focus to use keyboard controls." : "Game stream."} className="player-video" style={{ objectFit: videoFit }} onMouseMove={mouseMove}
        onPointerDown={event => { if (ended || connection !== "connected") return; event.preventDefault(); if (playMode === "pc") event.currentTarget.focus({ preventScroll: true });
          if (playMode === "phone") {
            if (touchGesture.current) return;
            const point = pointAt(event.clientX, event.clientY);
            if (!point) return;
            if (touchReleaseTimer.current !== null) { window.clearTimeout(touchReleaseTimer.current); touchReleaseTimer.current = null; releaseTapAction(); }
            sendInput({ type: "mouse", dx: 0, dy: 0, buttons: 0 }, "touch-action");
            const mode = screenSettingsRef.current.screenMode;
            touchGesture.current = startScreenGesture(event.pointerId, event.clientX, event.clientY, mode, performance.now());
            event.currentTarget.setPointerCapture(event.pointerId);
            // Looking never teleports the game cursor. Cursor mode keeps
            // direct menu taps and long-press drag for games that need them.
            if (mode === "cursor") {
              sendInput({ type: "pointer", dx: 0, dy: 0, ...point }, "touch-action");
              touchHoldTimer.current = window.setTimeout(() => {
              const gesture = touchGesture.current;
              if (gesture && !gesture.moved) {
                gesture.holding = true;
                pressTapAction(pointAt(gesture.x, gesture.y) || undefined);
              }
              touchHoldTimer.current = null;
              }, 450);
            }
          } else if (playMode === "pc" && event.pointerType !== "touch") {
            if (document.pointerLockElement === videoRef.current) {
              sendInput({type: "mouse", dx: 0, dy: 0, buttons: event.buttons}, "pc-pointer");
              return;
            }
            const point = pointAt(event.clientX, event.clientY);
            if (point) {
              event.currentTarget.setPointerCapture(event.pointerId);
              sendInput({ type: "mouse", dx: 0, dy: 0, ...point, buttons: event.buttons }, "pc-pointer");
            }
          }
        }}
        onPointerMove={event => { const gesture = touchGesture.current;
          if (playMode === "phone" && gesture?.id === event.pointerId) {
            event.preventDefault();
            const movement = screenGestureMovement(gesture, event.clientX, event.clientY, screenLookGain(screenSettingsRef.current.sensitivity) * ((inputArbiterRef.current.mouseButtons & 2) ? screenSettingsRef.current.aimSensitivity : 1), videoGeometryRef.current?.controls.width ?? 0);
            if (!movement) return;
            touchGesture.current = movement.gesture;
            if (movement.gesture.moved) {
              if (touchHoldTimer.current !== null) window.clearTimeout(touchHoldTimer.current);
              touchHoldTimer.current = null;
            }
            if (movement.pointer) sendInput({ ...movement.pointer, dy: movement.pointer.dy * screenSettingsRef.current.verticalSensitivity }, "touch-action");
            else if (gesture.mode === "cursor") {
              const point = pointAt(event.clientX, event.clientY);
              if (point) sendInput({ type: "pointer", dx: 0, dy: 0, ...point }, "touch-action");
            }
          } else if (playMode === "pc" && event.pointerType !== "touch" && document.pointerLockElement !== videoRef.current) {
            const point = pointAt(event.clientX, event.clientY);
            if (point) sendInput({ type: "pointer", dx: 0, dy: 0, ...point }, "pc-pointer");
          }
        }}
        onPointerUp={event => { const gesture = touchGesture.current;
          if (playMode === "phone" && gesture?.id === event.pointerId) {
            event.preventDefault();
            if (touchHoldTimer.current !== null) window.clearTimeout(touchHoldTimer.current);
            touchHoldTimer.current = null;
            touchGesture.current = null;
            // The browser may deliver the final sample only in pointer-up.
            // Never map that finger position to a PC cursor in Camera mode.
            const finalMovement = screenGestureMovement(gesture, event.clientX, event.clientY, screenLookGain(screenSettingsRef.current.sensitivity) * ((inputArbiterRef.current.mouseButtons & 2) ? screenSettingsRef.current.aimSensitivity : 1), videoGeometryRef.current?.controls.width ?? 0);
            if (finalMovement?.pointer) sendInput({ ...finalMovement.pointer, dy: finalMovement.pointer.dy * screenSettingsRef.current.verticalSensitivity }, "touch-action");
            const completedGesture = finalMovement?.gesture ?? gesture;
            if (gesture.holding) releaseTapAction();
            else if (shouldTapScreen(completedGesture, performance.now())) {
              const point = pointAt(event.clientX, event.clientY);
              if (point) {
                pressTapAction(gesture.mode === "cursor" ? point : undefined);
                touchReleaseTimer.current = window.setTimeout(() => {
                  releaseTapAction(); touchReleaseTimer.current = null;
                }, 130);
              }
            } else if (gesture.mode === "cursor") {
              const point = pointAt(event.clientX, event.clientY);
              if (point) sendInput({ type: "pointer", dx: 0, dy: 0, ...point }, "touch-action");
            }
          } else if (playMode === "pc" && event.pointerType !== "touch") {
            const point = document.pointerLockElement === videoRef.current ? null : pointAt(event.clientX, event.clientY);
            sendInput({ type: "mouse", dx: 0, dy: 0, ...(point || {}), buttons: event.buttons }, "pc-pointer");
          }
        }}
        onPointerCancel={event => { if (playMode === "phone" && touchGesture.current?.id === event.pointerId) {
          if (touchHoldTimer.current !== null) window.clearTimeout(touchHoldTimer.current);
          touchHoldTimer.current = null; touchGesture.current = null;
          releaseTapAction();
        } else if (playMode === "pc") { sendInput({type: "mouse", dx: 0, dy: 0, buttons: 0}, "pc-pointer"); } }}
        onLostPointerCapture={event => {
          if (playMode === "phone" && touchGesture.current?.id === event.pointerId) {
            if (touchHoldTimer.current !== null) window.clearTimeout(touchHoldTimer.current);
            touchHoldTimer.current = null;
            touchGesture.current = null;
            releaseTapAction();
          } else if (playMode === "pc") sendInput({type: "mouse", dx: 0, dy: 0, buttons: 0}, "pc-pointer");
        }}
        onContextMenu={event => event.preventDefault()} />
      {inputQueueWarning && <div className="input-queue-warning" role="alert">{inputQueueWarning}</div>}
      <div className="player-vignette" />
      {showLoading && <div className="player-loading">
        {connection === "failed" ? <WifiOff size={34}/> : <LoaderCircle className="spin" size={34}/>}
        <h2>{connection === "failed" ? "Connection interrupted" : "Your game is getting ready"}</h2>
        <p>{error || stageText(session.status)}</p>
        {connection !== "failed" && <div className="loading-steps">
          <span><Check size={15}/> Session reserved</span>
          <span><Radio size={15}/> Connecting to gaming PC</span>
          <span><Gamepad2 size={15}/> Preparing controls</span>
        </div>}
        {connection === "failed" && <div className="loading-actions"><button className="button button-primary" onClick={() => void switchHost()}>Choose another host</button><button className="button button-ghost" onClick={() => { void endSession().finally(onReturn); }}>Back to games</button></div>}
      </div>}
      {audioBlocked && !showLoading && <button className="audio-unlock" onClick={() => { void videoRef.current?.play().then(() => setAudioBlocked(false)); }}><Volume2 size={17}/> Tap to enable game audio</button>}
      {ended && <div className="player-ended"><div className="ended-icon"><Gamepad2 size={27}/></div><h2>Session ended</h2><p>{error || "Thanks for playing. Your play time has been finalized."}</p>{personalFree && <div className="player-final-bill"><span>Session</span><strong>Free personal play</strong></div>}{!personalFree && (session.currency === "COIN" || session.paymentMode === "coins") && <div className="player-final-bill"><span>Final game time</span><strong>{session.durationSeconds !== undefined && session.durationSeconds !== null ? formatDuration(session.durationSeconds) : session.startedAt ? formatDuration(elapsedSeconds) : "Playback start not confirmed"}</strong><span>Reserved for this session</span><strong><Coins size={15}/> {coinAmount(session.reservedCoinUnits ?? session.prepayCoinUnits ?? 0, session.coinScale || 100)} coins</strong><span>Final charge</span><strong>{session.chargeCoinUnits === null || session.chargeCoinUnits === undefined ? "Finalizing" : <><Coins size={15}/> {coinAmount(session.chargeCoinUnits, session.coinScale || 100)} coins</>}</strong>{session.refundCoinUnits ? <><span>Refunded to wallet</span><strong><Coins size={15}/> {coinAmount(session.refundCoinUnits, session.coinScale || 100)} coins</strong></> : null}{session.hostEarningsCoinUnits !== null && session.hostEarningsCoinUnits !== undefined ? <><span>Host earned</span><strong><Coins size={15}/> {coinAmount(session.hostEarningsCoinUnits, session.coinScale || 100)} coins</strong></> : null}</div>}<button className="button button-primary" onClick={onReturn}>Explore more games <ArrowLeft size={18}/></button></div>}
      {!ended && connection === "connected" && playMode === "phone" && <VirtualGamepad key={gameTitle} gameTitle={gameTitle} send={sendVirtualInput} show={touchShown} onToggle={() => setTouchShown(current => !current)} tapAction={tapAction} onTapActionChange={changeTapAction} fit={videoFit} onFitChange={setVideoFit} overlayStyle={overlayStyle} onScreenSettingsChange={changeScreenSettings} onConfigure={releaseAllInputs}/>}
    </div>

    {!ended && playMode === "phone" && <div className="portrait-player-prompt" role="status">
      <RotateCw size={16} aria-hidden="true"/><span>Turn sideways for a larger game view</span>
    </div>}

    <div className="player-topbar">
      <div className="player-identity"><div className="player-live"><span className="live-dot"/> LIVE SESSION</div><strong>{gameTitle}</strong></div>
      <div className="player-top-actions"><span className={`connection-pill ${quality.toLowerCase()}`}><Signal size={15}/> {quality}</span><span className="player-time" title={session.startedAt ? "Server-confirmed session elapsed time" : "Waiting for server playback-start confirmation"}>{session.startedAt ? formatDuration(elapsedSeconds) : "Pending"}</span><button className="player-icon" onClick={() => setDetails(current => !current)} title="Connection details"><Info size={18}/></button><button className="player-icon" onClick={() => void enterFullscreen()} title={expandedPlayer ? "Exit fullscreen" : "Fullscreen"} aria-label={expandedPlayer ? "Exit fullscreen" : "Fullscreen"}>{expandedPlayer ? <Minimize2 size={18}/> : <Maximize2 size={18}/> }</button><button className="player-end" onClick={() => setShowExitConfirm(true)} aria-label="End session">End session <X size={16}/></button></div>
    </div>

    {!ended && <div className="player-bottom-bar">
      <div className="player-device-status"><Gamepad2 size={17}/>{gamepadName ? <span>{gamepadName}</span> : <span>{playMode === "phone" ? (screenSettings.screenMode === "look" ? "Swipe to look · use your buttons to play" : "Tap or drag the picture · cursor mode") : "Keyboard and mouse are active"}</span>}</div>
      <div className="player-bottom-actions">{playMode === "phone" && <button onClick={() => setTouchShown(current => !current)}><Settings2 size={16}/> Touch controls</button>}{playMode === "pc" && <><button onClick={toggleMouseCapture}><MousePointer2 size={16}/> {pointerLocked ? "Release mouse" : "Capture mouse"}</button>{pointerLockNotice && <span role="status">{pointerLockNotice}</span>}</>}</div>
    </div>}

    {details && <div className="player-details surface">
      <div><strong>Connection details</strong><button className="icon-button" onClick={() => setDetails(false)}><X size={18}/></button></div>
      <dl>
        <dt>Quality</dt><dd>{quality}</dd>
        <dt>Picture quality</dt><dd><select aria-label="Picture quality" value={qualityPreference} onChange={event => changeQualityPreference(event.target.value as StreamQualityPreference)} style={{ background: "#18251f", color: "#f0f6f2", border: "1px solid #40564a", borderRadius: 8, padding: "6px 8px", maxWidth: "100%" }}><option value="auto">Auto · follows your connection</option><option value="standard">Standard · lower data use</option><option value="clear">Sharper · higher data use</option></select></dd>
        <dt>Encoder</dt><dd>{transport === "relay" ? "Relay profile · 720p" : encoderQuality ? `${encoderQuality.bitrateMbps} Mbps · ${streamQualityLabel(encoderQuality.reason)}` : "Standard profile · checking host support"}</dd>
        <dt>Transport</dt><dd>{transport === "relay" ? "HTTPS relay · higher delay" : transport === "webrtc" ? "Direct WebRTC" : "Connecting"}</dd>
        <dt>Network path</dt><dd>{transport === "relay" ? "HTTPS relay" : metrics.networkPath || "Measuring…"}</dd>
        <dt>Network RTT</dt><dd>{transport === "relay" ? "Unavailable on relay" : metrics.rttMs === undefined ? "Measuring…" : `${metrics.rttMs} ms`}</dd>
        <dt>Input round trip</dt><dd>{transport === "relay" ? "Unavailable on relay" : metrics.inputRttMs === undefined ? "Measuring…" : `${metrics.inputRttMs} ms to host`}</dd>
        {transport === "relay" ? <>
          <dt>Relay server round trip</dt><dd>{metrics.relayRttMs === undefined ? "Measuring…" : `${metrics.relayRttMs} ms · excludes host leg`}</dd>
          <dt>Buffer ahead</dt><dd>{metrics.relayBufferMs === undefined ? "Measuring…" : `${metrics.relayBufferMs} ms`}</dd>
          <dt>Queued video</dt><dd>{metrics.relayQueueBytes === undefined ? "0 B" : `${Math.round(metrics.relayQueueBytes / 1024)} KB`}</dd>
          <dt>Oldest queued</dt><dd>{metrics.relayQueueAgeMs === undefined ? "0 ms" : `${metrics.relayQueueAgeMs} ms`}</dd>
          <dt>Dropped segments</dt><dd>{metrics.relayDroppedSegments ?? 0}</dd>
        </> : <>
          <dt>Jitter buffer avg</dt><dd>{metrics.jitterBufferAverageMs === undefined ? "Measuring…" : `${metrics.jitterBufferAverageMs} ms/sample`}</dd>
          <dt>Jitter buffer min</dt><dd>{metrics.jitterBufferMinimumMs === undefined ? "Measuring…" : `${metrics.jitterBufferMinimumMs} ms/sample`}</dd>
          <dt>Dropped frames</dt><dd>{metrics.droppedFrames ?? 0} in last sample</dd>
          <dt>Decode time</dt><dd>{metrics.decodeMs === undefined ? "Measuring…" : `${metrics.decodeMs} ms/frame`}</dd>
          <dt>Video rate</dt><dd>{metrics.bitrateMbps === undefined ? "Measuring…" : `${metrics.bitrateMbps} Mbps`}</dd>
        </>}
        <dt>Packet loss</dt><dd>{metrics.packetLoss === undefined || transport === "relay" ? "Unavailable" : `${metrics.packetLoss}%`}</dd>
        <dt>Network jitter</dt><dd>{metrics.jitterMs === undefined || transport === "relay" ? "Unavailable" : `${metrics.jitterMs} ms`}</dd>
        <dt>Stream frame</dt><dd>{metrics.resolution ? `${metrics.resolution}${metrics.fps ? ` · ${metrics.fps} FPS` : ""}` : "Waiting for video"}</dd>
        <dt>Screen area</dt><dd>{displaySize}</dd><dt>Game picture</dt><dd>{gameAreaSize}</dd>
        <dt>Safe area T/R/B/L</dt><dd>{displayInfo ? `${Math.round(displayInfo.safeArea.top)}/${Math.round(displayInfo.safeArea.right)}/${Math.round(displayInfo.safeArea.bottom)}/${Math.round(displayInfo.safeArea.left)} px` : "Measuring…"}</dd>
        <dt>Display fit</dt><dd>{videoFit === "contain" ? "Fit whole game" : "Fill screen · cropped"}</dd>
        <dt>Visual viewport</dt><dd>{displayInfo?.visualViewport ? `${Math.round(displayInfo.visualViewport.width)}×${Math.round(displayInfo.visualViewport.height)} px · offset ${displayInfo.visualViewport.offsetLeft.toFixed(1)}, ${displayInfo.visualViewport.offsetTop.toFixed(1)} · scale ${displayInfo.visualViewport.scale.toFixed(2)}` : "Unavailable"}</dd>
        <dt>Layout viewport</dt><dd>{displayInfo ? `${Math.round(displayInfo.layoutViewport.width)}×${Math.round(displayInfo.layoutViewport.height)} px · DPR ${displayInfo.layoutViewport.devicePixelRatio.toFixed(2)}` : "Measuring…"}</dd>
        <dt>Player stage rect</dt><dd>{displayInfo ? `${displayInfo.stageRect.left.toFixed(1)}, ${displayInfo.stageRect.top.toFixed(1)} · ${displayInfo.stageRect.width.toFixed(1)}×${displayInfo.stageRect.height.toFixed(1)} px` : "Measuring…"}</dd>
        <dt>Video element rect</dt><dd>{displayInfo ? `${displayInfo.videoRect.left.toFixed(1)}, ${displayInfo.videoRect.top.toFixed(1)} · ${displayInfo.videoRect.width.toFixed(1)}×${displayInfo.videoRect.height.toFixed(1)} px` : "Measuring…"}</dd>
        <dt>Intrinsic video</dt><dd>{displayInfo?.intrinsicVideo.width && displayInfo.intrinsicVideo.height ? `${displayInfo.intrinsicVideo.width}×${displayInfo.intrinsicVideo.height}` : "Waiting for video metadata"}</dd>
        <dt>Fullscreen</dt><dd>{displayInfo?.fullscreen ? "Native fullscreen" : expandedPlayer ? "Expanded player" : "Inactive"}</dd>
        <dt>Build IDs</dt><dd>Web {webBuildId} · API {apiBuild.version || "?"}/{apiBuild.buildId || "?"} (p{apiBuild.protocolMajor ?? "?"}) · Host {hostBuild.version || "legacy/unknown"}/{hostBuild.buildId || "unknown"} (p{hostBuild.protocolMajor ?? "?"})</dd>
        <dt>Input</dt><dd>{controlReady ? "Ready" : "Connecting"}</dd>
        <dt>Peer</dt><dd>{diagnostics.peer}</dd><dt>ICE</dt><dd>{diagnostics.ice}</dd><dt>Signalling</dt><dd>{diagnostics.signal}</dd>
        <dt>Answer</dt><dd>{diagnostics.answer ? "Received" : "Waiting"}</dd><dt>Candidates</dt><dd>{diagnostics.localIce} sent · {diagnostics.remoteIce} received</dd>
        <dt>Selected route</dt><dd>{diagnostics.selectedPath || "No candidate pair selected"}</dd>
        <dt>Recent RTC pairs</dt><dd>{diagnostics.candidatePairs.length ? diagnostics.candidatePairs.slice(0, 3).map(pair => `${pair.state} ${pair.localType} ↔ ${pair.remoteType}${pair.rttMs === undefined ? "" : ` · ${pair.rttMs} ms RTT`}${pair.selected ? " · selected" : ""}`).join("; ") : "None reported yet"}</dd>
        <dt>Inbound video</dt><dd>{diagnostics.inboundVideo ? `${diagnostics.inboundVideo.packetsReceived.toLocaleString()} packets · ${diagnostics.inboundVideo.framesDecoded.toLocaleString()} decoded` : "No video stats yet"}</dd>
        <dt>Last RTC sample</dt><dd>{diagnostics.lastStatsAt ? new Date(diagnostics.lastStatsAt).toLocaleTimeString() : "Waiting for stats"}</dd>
      </dl>
      <details style={{ margin: "12px 0", fontSize: 11 }}><summary style={{ cursor: "pointer", color: "#c9d9c9" }}>Connection timeline ({diagnostics.routeEvents.length})</summary><ol style={{ display: "grid", gap: 7, paddingLeft: 20, margin: "10px 0", overflowWrap: "anywhere" }}>{diagnostics.routeEvents.map((event, index) => <li key={`${event.at}-${index}`}><time>{new Date(event.at).toLocaleTimeString()}</time> · {event.message}</li>)}</ol><small>Candidate addresses and session credentials are excluded.</small></details>
      <button className="button button-outline" type="button" onClick={() => void copyDisplayReport()}>{reportCopied ? "Display report copied" : reportCopyFailed ? "Copy failed · select report below" : "Copy display report"}</button>
      <pre className="display-diagnostics-report">{displayReport}</pre>
    </div>}
    {showExitConfirm && <div className="modal-backdrop"><div className="exit-dialog surface"><AlertCircle size={25}/><h2>End this session?</h2><p>Your game will close and your play time will be finalized.</p><div><button className="button button-ghost" onClick={() => setShowExitConfirm(false)}>Keep playing</button><button className="button button-danger" onClick={() => void endSession()}>End session</button></div></div></div>}
  </div>, document.body);
}
