"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { pointToVideo, videoGeometry, type Rect, type VideoFit } from "@/lib/videoGeometry";

type Snapshot = {
  layoutViewport: { width: number; height: number; dpr: number };
  visualViewport: { width: number; height: number; offsetLeft: number; offsetTop: number; scale: number } | null;
  screen: { width: number; height: number; orientation: string; angle: number | null };
  stageRect: Rect;
  videoRect: Rect;
  pictureRect: Rect;
  controlRect: Rect;
  source: { width: number; height: number; frame: number };
  fit: VideoFit;
  fullscreen: boolean;
  ancestors: Array<{ tag: string; className: string; position: string; transform: string; filter: string; contain: string; rect: Rect }>;
};

export function PlayerViewportLab() {
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const geometryRef = useRef<ReturnType<typeof videoGeometry> | null>(null);
  const frameRef = useRef(0);
  const tapRef = useRef<{ point: { x: number; y: number }; until: number } | null>(null);
  const [fit, setFit] = useState<VideoFit>("contain");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [tap, setTap] = useState("Tap inside the picture to test point mapping");
  const [copied, setCopied] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(true);

  useEffect(() => {
    document.body.classList.add("player-open");
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return () => document.body.classList.remove("player-open");

    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return () => document.body.classList.remove("player-open");
    canvas.width = 1920;
    canvas.height = 1080;
    let alive = true;
    let frameRequest = 0;
    const draw = () => {
      if (!alive) return;
      const w = canvas.width;
      const h = canvas.height;
      const frame = ++frameRef.current;
      ctx.fillStyle = "#10191c";
      ctx.fillRect(0, 0, w, h);
      const edge = 36;
      ctx.fillStyle = "#ef564c"; ctx.fillRect(0, 0, w, edge);
      ctx.fillStyle = "#368bf0"; ctx.fillRect(0, h - edge, w, edge);
      ctx.fillStyle = "#7dde55"; ctx.fillRect(0, 0, edge, h);
      ctx.fillStyle = "#f0cd44"; ctx.fillRect(w - edge, 0, edge, h);

      ctx.strokeStyle = "rgba(255,255,255,.5)";
      ctx.lineWidth = 3;
      ctx.setLineDash([14, 12]);
      for (const portion of [0.1, 0.5, 0.9]) {
        ctx.beginPath(); ctx.moveTo(w * portion, edge); ctx.lineTo(w * portion, h - edge); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(edge, h * portion); ctx.lineTo(w - edge, h * portion); ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 42px system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(`P2PLAYR DISPLAY TEST  ·  FRAME ${String(frame).padStart(8, "0")}`, 76, 78);
      ctx.font = "30px system-ui, sans-serif";
      ctx.fillText("16:9 source  ·  colored bars mark the actual four image edges", 76, 142);
      ctx.fillText("White grid marks 10% / 50% / 90% of source coordinates", 76, 188);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = "bold 44px system-ui, sans-serif";
      ctx.fillText("CENTER", w / 2, h / 2 - 44);
      ctx.font = "30px system-ui, sans-serif";
      ctx.fillText(`${w} × ${h}`, w / 2, h / 2 + 12);
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.font = "bold 30px system-ui, sans-serif";
      ctx.fillStyle = "#101010";
      ctx.fillText("TOP", 78, edge + 48);
      ctx.fillText("LEFT", edge + 44, h / 2 - 17);
      ctx.fillStyle = "#fff";
      ctx.fillText("RIGHT", w - edge - 122, h / 2 - 17);
      ctx.fillText("BOTTOM", 78, h - edge - 81);

      const latestTap = tapRef.current;
      if (latestTap && performance.now() < latestTap.until) {
        const x = latestTap.point.x * w;
        const y = latestTap.point.y * h;
        ctx.fillStyle = "rgba(65,255,125,.3)";
        ctx.fillRect(Math.floor(x / (w / 3)) * (w / 3), Math.floor(y / (h / 3)) * (h / 3), w / 3, h / 3);
        ctx.strokeStyle = "#fff"; ctx.lineWidth = 8;
        ctx.beginPath(); ctx.arc(x, y, 28, 0, Math.PI * 2); ctx.stroke();
      }
      frameRequest = requestAnimationFrame(draw);
    };

    try {
      const stream = canvas.captureStream(30);
      video.srcObject = stream;
      void video.play().catch(() => setTap("Press Play if the browser blocked synthetic video autoplay"));
      draw();
      const measure = () => {
        const stage = stageRef.current;
        const currentVideo = videoRef.current;
        if (!stage || !currentVideo) return;
        const rectOf = (element: Element): Rect => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
        };
        const stageRect = rectOf(stage);
        const videoRect = rectOf(currentVideo);
        const geometry = videoGeometry(videoRect, currentVideo.videoWidth || 1920, currentVideo.videoHeight || 1080, fit);
        geometryRef.current = geometry;
        const ancestors: Snapshot["ancestors"] = [];
        let parent = stage.parentElement;
        while (parent && ancestors.length < 8) {
          const style = getComputedStyle(parent);
          ancestors.push({
            tag: parent.tagName.toLowerCase(), className: typeof parent.className === "string" ? parent.className : "",
            position: style.position, transform: style.transform, filter: style.filter, contain: style.contain, rect: rectOf(parent),
          });
          parent = parent.parentElement;
        }
        setSnapshot({
          layoutViewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio || 1 },
          visualViewport: window.visualViewport ? {
            width: window.visualViewport.width, height: window.visualViewport.height,
            offsetLeft: window.visualViewport.offsetLeft, offsetTop: window.visualViewport.offsetTop, scale: window.visualViewport.scale,
          } : null,
          screen: {
            width: screen.width, height: screen.height,
            orientation: screen.orientation?.type || "unavailable", angle: screen.orientation?.angle ?? null,
          },
          stageRect, videoRect, pictureRect: geometry.image, controlRect: geometry.controls,
          source: { width: currentVideo.videoWidth, height: currentVideo.videoHeight, frame: frameRef.current },
          fit, fullscreen: document.fullscreenElement === stage, ancestors,
        });
      };
      const observer = new ResizeObserver(measure);
      observer.observe(stageRef.current!);
      observer.observe(video);
      window.addEventListener("resize", measure);
      window.addEventListener("orientationchange", measure);
      window.visualViewport?.addEventListener("resize", measure);
      window.visualViewport?.addEventListener("scroll", measure);
      document.addEventListener("fullscreenchange", measure);
      video.addEventListener("loadedmetadata", measure);
      measure();

      const refresh = window.setInterval(measure, 500);
      return () => {
        alive = false;
        cancelAnimationFrame(frameRequest);
        window.clearInterval(refresh);
        observer.disconnect();
        window.removeEventListener("resize", measure);
        window.removeEventListener("orientationchange", measure);
        window.visualViewport?.removeEventListener("resize", measure);
        window.visualViewport?.removeEventListener("scroll", measure);
        document.removeEventListener("fullscreenchange", measure);
        video.removeEventListener("loadedmetadata", measure);
        stream.getTracks().forEach(track => track.stop());
        video.srcObject = null;
        document.body.classList.remove("player-open");
      };
    } catch {
      setTap("This browser cannot create the synthetic video stream");
      return () => document.body.classList.remove("player-open");
    }
  }, [fit]);

  const onPointerDown = (event: PointerEvent<HTMLVideoElement>) => {
    event.preventDefault();
    const geometry = geometryRef.current;
    const point = geometry && pointToVideo(event.clientX, event.clientY, geometry, fit);
    if (!point) { setTap("Ignored: tap landed outside the visible game picture"); return; }
    tapRef.current = { point, until: performance.now() + 650 };
    setTap(`Mapped click to source ${Math.round(point.x * 100)}%, ${Math.round(point.y * 100)}%`);
  };

  async function fullscreen() {
    try { await stageRef.current?.requestFullscreen?.(); }
    catch { setTap("Container fullscreen is unavailable here; the viewport measurements still update"); }
  }

  async function copyReport() {
    if (!snapshot) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { setTap("Clipboard unavailable; use the visible geometry below"); }
  }

  const controls = snapshot?.controlRect;
  const stage = snapshot?.stageRect;
  const markerStyle = controls && stage ? {
    left: controls.left - stage.left + controls.width * 0.1,
    top: controls.top - stage.top + controls.height * 0.1,
  } : undefined;

  return <div ref={stageRef} className="player-shell is-phone-mode">
    <canvas ref={canvasRef} width={1920} height={1080} aria-hidden="true" style={{ position: "fixed", left: -2400, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}/>
    <div className="player-video-wrap">
      <video ref={videoRef} className="player-video" autoPlay muted playsInline style={{ objectFit: fit }} onPointerDown={onPointerDown} />
    </div>
    {markerStyle && <div aria-hidden="true" style={{ position: "absolute", zIndex: 5, ...markerStyle, width: 20, height: 20, border: "2px solid #bbf184", borderRadius: "50%", background: "#bbf18466", pointerEvents: "none" }} />}
    <div className="player-topbar">
      <div className="player-identity"><strong>P2Playr display test</strong><span>Local development only</span></div>
      <div className="player-top-actions">
        <button className="player-icon" aria-label={detailsOpen ? "Hide geometry details" : "Show geometry details"} onClick={() => setDetailsOpen(value => !value)}>▤</button>
        <button className="player-icon" aria-label="Enter fullscreen" onClick={() => void fullscreen()}>⛶</button>
        <button className="player-end" onClick={() => window.history.back()}>Back</button>
      </div>
    </div>
    {detailsOpen && <div style={{ position: "absolute", zIndex: 9, right: 12, bottom: 12, width: "min(420px, calc(100vw - 24px))", maxHeight: "42dvh", overflow: "auto", padding: 10, borderRadius: 10, background: "#06110ee6", color: "#f5f7ef", font: "12px/1.4 ui-monospace, monospace", pointerEvents: "auto" }}>
      <div><strong>Fit:</strong> <button className="button button-outline" onClick={() => setFit("contain")}>Whole frame</button> <button className="button button-outline" onClick={() => setFit("cover")}>Fill / crop</button> <button className="button button-outline" onClick={() => void copyReport()}>{copied ? "Copied" : "Copy geometry"}</button></div>
      <p style={{ margin: "8px 0" }}>{tap}</p>
      <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{snapshot ? JSON.stringify(snapshot, null, 2) : "Measuring player frame…"}</pre>
    </div>}
    {controls && <span style={{ position: "absolute", zIndex: 8, top: 8, left: 8, padding: 4, background: "#000b", pointerEvents: "none" }}>Touch point inside image; gutters are ignored</span>}
  </div>;
}
