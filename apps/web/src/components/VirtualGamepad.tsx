"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Grip, MousePointer2, RotateCcw, Settings2, X } from "lucide-react";
import { gamepadMessage, type InputMessage } from "@/lib/input";
import { bindingOptions, buttonIndex, controlIds, defaultBindings, mappedInput, normalizedBindings,
  type RightStickMode, type TouchBindings, type TouchMode } from "@/lib/touchProfile";
import type { VideoFit } from "@/lib/videoGeometry";

type GroupId = "leftStick" | "rightStick" | "dpad" | "face" | "leftShoulder" | "rightShoulder" | "system" | "touchpad";
type Position = { x: number; y: number };
type Layout = Record<GroupId, Position>;
type QuickButton = "A" | "B" | "X" | "Y";
const quickButtonIds: QuickButton[] = ["Y", "X", "B", "A"];
type Settings = { size: number; opacity: number; layout: Layout; mode: TouchMode;
  rightStickMode: RightStickMode; sensitivity: number; bindings: TouchBindings; showExtra: boolean;
  quickButtons: QuickButton[] };

const defaultLayout: Layout = {
  leftStick: { x: 12, y: 77 },
  rightStick: { x: 69, y: 81 },
  dpad: { x: 32, y: 83 },
  face: { x: 81, y: 70 },
  leftShoulder: { x: 9, y: 31 },
  rightShoulder: { x: 91, y: 31 },
  system: { x: 50, y: 88 },
  touchpad: { x: 50, y: 72 },
};

function defaults(gameTitle: string): Settings { return {
  size: 90,
  opacity: 35,
  layout: defaultLayout,
  mode: "keyboard",
  rightStickMode: "mouse",
  sensitivity: 18,
  bindings: defaultBindings(gameTitle),
  showExtra: false,
  quickButtons: /valorant/i.test(gameTitle) ? ["X", "Y"] : ["Y"],
}; }

function readSettings(storageKey: string, gameTitle: string): Settings {
  const base = defaults(gameTitle);
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || "null") as Partial<Settings> | null;
    if (!saved) return base;
    return {
      size: Math.max(65, Math.min(145, Number(saved.size) || base.size)),
      opacity: Math.max(15, Math.min(100, Number(saved.opacity) || base.opacity)),
      layout: { ...base.layout, ...saved.layout },
      mode: saved.mode === "gamepad" ? "gamepad" : "keyboard",
      rightStickMode: saved.rightStickMode === "keys" ? "keys" : "mouse",
      sensitivity: Math.max(4, Math.min(40, Number(saved.sensitivity) || 18)),
      bindings: normalizedBindings(gameTitle, saved.bindings),
      showExtra: saved.showExtra === true,
      quickButtons: Array.isArray(saved.quickButtons)
        ? quickButtonIds.filter(id => saved.quickButtons?.includes(id)) : base.quickButtons,
    };
  } catch { return base; }
}

export function VirtualGamepad({ send, show, onToggle, gameTitle, tapAction, onTapActionChange, fit, onFitChange, overlayStyle }: { send: (message: InputMessage) => void; show: boolean; onToggle: () => void; gameTitle: string; tapAction: string; onTapActionChange: (action: string) => void; fit: VideoFit; onFitChange: (fit: VideoFit) => void; overlayStyle?: CSSProperties }) {
  const storageKey = `nextrohub:touch-controls:v5:${gameTitle.toLowerCase()}`;
  const rootRef = useRef<HTMLDivElement>(null);
  const axesRef = useRef([0, 0, 0, 0]);
  const buttonsRef = useRef(Array(17).fill(0) as number[]);
  const buttonDownAt = useRef(new Map<number, number>());
  const buttonReleaseTimers = useRef(new Map<number, number>());
  const [settings, setSettings] = useState<Settings>(() => defaults(gameTitle));
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [panel, setPanel] = useState(false);
  const [edit, setEdit] = useState(false);
  const [sticks, setSticks] = useState({ leftStick: { x: 0, y: 0 }, rightStick: { x: 0, y: 0 } });
  const mouseRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const mouseButtonsRef = useRef(0);
  const mappedMouseRef = useRef(0);
  const sentMouseRef = useRef(0);
  const sentKeysRef = useRef(new Set<string>());
  const mouseTapTimer = useRef<number | null>(null);

  useEffect(() => { setSettings(readSettings(storageKey, gameTitle)); setSettingsLoaded(true); }, [storageKey, gameTitle]);
  useEffect(() => { if (settingsLoaded) localStorage.setItem(storageKey, JSON.stringify(settings)); }, [settings, settingsLoaded, storageKey]);
  const releaseKeys = useCallback(() => {
    for (const code of sentKeysRef.current) send({ type: "key", code, down: false });
    sentKeysRef.current.clear();
  }, [send]);
  const syncMouse = useCallback(() => {
    const next = mouseButtonsRef.current | mappedMouseRef.current;
    if (next !== sentMouseRef.current) {
      sentMouseRef.current = next;
      send({ type: "mouse", dx: 0, dy: 0, buttons: next });
    }
  }, [send]);
  const emit = useCallback(() => {
    if (settings.mode === "gamepad") {
      send(gamepadMessage(axesRef.current, buttonsRef.current));
      return;
    }
    const next = mappedInput(axesRef.current, buttonsRef.current, settings.bindings, settings.rightStickMode);
    for (const code of sentKeysRef.current) if (!next.keys.has(code)) send({ type: "key", code, down: false });
    for (const code of next.keys) if (!sentKeysRef.current.has(code)) send({ type: "key", code, down: true });
    sentKeysRef.current = next.keys;
    mappedMouseRef.current = next.mouseButtons;
    syncMouse();
  }, [send, settings.mode, settings.bindings, settings.rightStickMode, syncMouse]);
  useEffect(() => { emit(); }, [emit]);
  useEffect(() => () => {
    for (const timer of buttonReleaseTimers.current.values()) window.clearTimeout(timer);
    buttonReleaseTimers.current.clear();
    if (mouseTapTimer.current !== null) window.clearTimeout(mouseTapTimer.current);
    releaseKeys();
    send(gamepadMessage([0, 0, 0, 0], Array(17).fill(0)));
    send({ type: "mouse", dx: 0, dy: 0, buttons: 0 });
  }, [send, releaseKeys]);
  useEffect(() => {
    if (!show) {
      for (const timer of buttonReleaseTimers.current.values()) window.clearTimeout(timer);
      buttonReleaseTimers.current.clear();
      if (mouseTapTimer.current !== null) window.clearTimeout(mouseTapTimer.current);
      mouseTapTimer.current = null;
      buttonDownAt.current.clear();
      axesRef.current = [0, 0, 0, 0];
      buttonsRef.current = Array(17).fill(0);
      mouseButtonsRef.current = 0;
      mappedMouseRef.current = 0;
      sentMouseRef.current = 0;
      setSticks({ leftStick: { x: 0, y: 0 }, rightStick: { x: 0, y: 0 } });
      releaseKeys();
      send(gamepadMessage(axesRef.current, buttonsRef.current));
      send({ type: "mouse", dx: 0, dy: 0, buttons: 0 });
    }
  }, [show, send, releaseKeys]);
  useEffect(() => {
    if (!show) return;
    const timer = window.setInterval(() => {
      const x = axesRef.current[2], y = axesRef.current[3];
      if (Math.abs(x) <= 0.08 && Math.abs(y) <= 0.08) return;
      if (settings.mode === "keyboard" && settings.rightStickMode === "mouse") {
        send({ type: "pointer", dx: x * settings.sensitivity, dy: y * settings.sensitivity });
      } else if (settings.mode === "gamepad") send(gamepadMessage(axesRef.current, buttonsRef.current));
    }, 33);
    return () => window.clearInterval(timer);
  }, [show, send, settings.mode, settings.rightStickMode, settings.sensitivity]);

  const setAxis = useCallback((index: number, value: number) => { axesRef.current[index] = value; emit(); }, [emit]);
  const setButton = useCallback((index: number, down: boolean) => { buttonsRef.current[index] = down ? 1 : 0; emit(); }, [emit]);
  const resetOutputs = () => {
    axesRef.current = [0, 0, 0, 0];
    buttonsRef.current = Array(17).fill(0);
    mouseButtonsRef.current = 0;
    mappedMouseRef.current = 0;
    releaseKeys();
    syncMouse();
    send(gamepadMessage(axesRef.current, buttonsRef.current));
    setSticks({ leftStick: { x: 0, y: 0 }, rightStick: { x: 0, y: 0 } });
  };
  const mouseButton = (bit: number, down: boolean) => {
    mouseButtonsRef.current = down ? mouseButtonsRef.current | bit : mouseButtonsRef.current & ~bit;
    syncMouse();
  };

  function releaseButton(index: number, cancelled = false) {
    const prior = buttonReleaseTimers.current.get(index);
    if (prior !== undefined) window.clearTimeout(prior);
    buttonReleaseTimers.current.delete(index);
    const held = performance.now() - (buttonDownAt.current.get(index) ?? 0);
    buttonDownAt.current.delete(index);
    // A browser tap can be shorter than the 33 ms gamepad send interval and a
    // game's input poll. Keep ordinary taps down long enough to be observed.
    const delay = cancelled ? 0 : Math.max(0, 120 - held);
    if (delay === 0) setButton(index, false);
    else buttonReleaseTimers.current.set(index, window.setTimeout(() => {
      buttonReleaseTimers.current.delete(index);
      setButton(index, false);
    }, delay));
  }

  function moveGroup(id: GroupId, event: React.PointerEvent<HTMLDivElement>) {
    if (!edit || !rootRef.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const move = (x: number, y: number) => {
      const rect = rootRef.current!.getBoundingClientRect();
      const px = Math.max(6, Math.min(94, ((x - rect.left) / rect.width) * 100));
      const py = Math.max(8, Math.min(92, ((y - rect.top) / rect.height) * 100));
      setSettings(current => ({ ...current, layout: { ...current.layout, [id]: { x: px, y: py } } }));
    };
    move(event.clientX, event.clientY);
  }

  function group(id: GroupId, child: React.ReactNode, extraClass = "") {
    const position = settings.layout[id];
    return <div key={id} className={`pad-group ${extraClass} ${edit ? "pad-editable" : ""}`} style={{ left: `${position.x}%`, top: `${position.y}%` }} data-group={id}
      onPointerDown={event => moveGroup(id, event)}
      onPointerMove={event => { if (edit && event.currentTarget.hasPointerCapture(event.pointerId)) moveGroup(id, event); }}>
      {edit && <span className="pad-drag-label"><Grip size={12}/> Drag</span>}{child}
    </div>;
  }

  function stick(id: "leftStick" | "rightStick", firstAxis: 0 | 2) {
    const value = sticks[id];
    const update = (event: React.PointerEvent<HTMLDivElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      const radius = rect.width / 2;
      const dx = (event.clientX - (rect.left + radius)) / (radius * 0.78);
      const dy = (event.clientY - (rect.top + radius)) / (radius * 0.78);
      const magnitude = Math.max(1, Math.hypot(dx, dy));
      const x = Math.max(-1, Math.min(1, dx / magnitude));
      const y = Math.max(-1, Math.min(1, dy / magnitude));
      setSticks(current => ({ ...current, [id]: { x, y } }));
      setAxis(firstAxis, x);
      setAxis(firstAxis + 1, y);
    };
    const release = () => {
      setSticks(current => ({ ...current, [id]: { x: 0, y: 0 } }));
      setAxis(firstAxis, 0);
      setAxis(firstAxis + 1, 0);
    };
    return group(id, <div className="joystick" aria-label={id === "leftStick" ? "Left stick" : "Right stick"}
      onPointerDown={event => { if (edit) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); update(event); }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) update(event); }}
      onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}>
      <div className="joystick-knob" style={{ transform: `translate(${value.x * 26}px, ${value.y * 26}px)` }} />
    </div>, "stick-group");
  }

  function padButton(label: keyof typeof buttonIndex, className = "", display: string = label) {
    return <button type="button" key={label} className={`pad-button ${className}`} aria-label={label}
      title={settings.mode === "keyboard" ? `${label}: ${settings.bindings[label]}` : `${label}: Xbox button`}
      onPointerDown={event => {
        if (edit) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const index = buttonIndex[label];
        const prior = buttonReleaseTimers.current.get(index);
        if (prior !== undefined) window.clearTimeout(prior);
        buttonReleaseTimers.current.delete(index);
        buttonDownAt.current.set(index, performance.now());
        setButton(index, true);
      }}
      onPointerUp={() => { if (!edit) releaseButton(buttonIndex[label]); }}
      onPointerCancel={() => releaseButton(buttonIndex[label], true)}>{display}</button>;
  }

  const compactLabel = (id: keyof typeof buttonIndex) => {
    if (settings.mode !== "keyboard") return id;
    const binding = settings.bindings[id];
    if (binding === "MouseLeft") return "Click";
    if (binding === "MouseRight") return "Aim";
    if (binding.startsWith("Key")) return binding.slice(3);
    return binding === "None" ? "—" : binding;
  };

  if (!show) return <button className="touch-show-button" onClick={onToggle}><Settings2 size={17}/> Show touch controls</button>;

  return <div ref={rootRef} className={`virtual-gamepad is-picture-area ${edit ? "is-editing" : ""}`} style={{ ["--pad-scale" as string]: settings.size / 100, ["--pad-opacity" as string]: settings.opacity / 100, ...overlayStyle }}>
    <div className="pad-settings-bar">
      <button onClick={() => { setPanel(!panel); setEdit(false); }} aria-label="Touch control settings"><Settings2 size={17}/></button>
      <button onClick={onToggle} aria-label="Hide touch controls"><X size={17}/></button>
    </div>
    {panel && <div className="pad-settings-panel" onPointerDown={event => event.stopPropagation()}>
      <strong>Touch controls · {gameTitle}</strong>
      <p className="pad-settings-help">Keyboard + mouse works without a controller driver. Xbox mode needs a virtual controller installed on the PC.</p>
      <label>Screen fit <select aria-label="Screen fit" value={fit} onChange={event => onFitChange(event.target.value as VideoFit)}>
        <option value="contain">Fit whole game</option><option value="cover">Fill screen (crops edges)</option>
      </select></label>
      {fit === "cover" && <p className="pad-settings-help">Fill screen zooms in and may hide game menus or edge UI.</p>}
      <label>Input mode <select aria-label="Touch input mode" value={settings.mode} onChange={event => { resetOutputs(); setSettings(current => ({ ...current, mode: event.target.value as TouchMode })); }}>
        <option value="keyboard">Keyboard + mouse</option><option value="gamepad">Xbox controller</option>
      </select></label>
      {settings.mode === "keyboard" && <>
        <label>Tap picture <select aria-label="Tap picture binding" value={tapAction} onChange={event => onTapActionChange(event.target.value)}>
          {bindingOptions.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select></label>
        <label>Right stick <select aria-label="Right stick mode" value={settings.rightStickMode} onChange={event => { resetOutputs(); setSettings(current => ({ ...current, rightStickMode: event.target.value as RightStickMode })); }}>
          <option value="mouse">Move mouse</option><option value="keys">Use mapped keys</option>
        </select></label>
        {settings.rightStickMode === "mouse" && <label>Look speed <span>{settings.sensitivity}</span><input type="range" min="4" max="40" value={settings.sensitivity} onChange={event => setSettings(current => ({ ...current, sensitivity: Number(event.target.value) }))}/></label>}
        <details className="pad-bindings"><summary>Change button and stick bindings</summary><div>
          {controlIds.filter(id => settings.rightStickMode === "keys" || !id.startsWith("right")).map(id => <label key={id}>{id.replace(/^left/, "Left stick ").replace(/^right/, "Right stick ")}
            <select aria-label={`${id} binding`} value={settings.bindings[id]} onChange={event => setSettings(current => ({ ...current, bindings: { ...current.bindings, [id]: event.target.value } }))}>
              {bindingOptions.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
            </select></label>)}
        </div></details>
      </>}
      <label>Size <span>{settings.size}%</span><input type="range" min="65" max="145" value={settings.size} onChange={event => setSettings(current => ({ ...current, size: Number(event.target.value) }))}/></label>
      <label>Opacity <span>{settings.opacity}%</span><input type="range" min="15" max="100" value={settings.opacity} onChange={event => setSettings(current => ({ ...current, opacity: Number(event.target.value) }))}/></label>
      <label className="pad-extra-toggle">Extra controls <input type="checkbox" checked={settings.showExtra} onChange={event => setSettings(current => ({ ...current, showExtra: event.target.checked }))}/></label>
      {!settings.showExtra && <div className="pad-quick-buttons"><strong>Buttons on screen</strong>{quickButtonIds.map(id => <label key={id} className="pad-extra-toggle">{id} · {compactLabel(id)} <input type="checkbox" checked={settings.quickButtons.includes(id)} onChange={event => setSettings(current => ({ ...current, quickButtons: event.target.checked ? [...current.quickButtons, id] : current.quickButtons.filter(button => button !== id) }))}/></label>)}</div>}
      <div className="pad-settings-actions"><button onClick={() => { setEdit(!edit); setPanel(false); }}>{edit ? "Done" : "Move buttons"}</button><button onClick={() => { resetOutputs(); setSettings(defaults(gameTitle)); }}><RotateCcw size={14}/> Reset</button></div>
    </div>}
    {edit && <button className="pad-edit-done" onClick={() => setEdit(false)}>Done moving controls</button>}
    {stick("leftStick", 0)}
    {stick("rightStick", 2)}
    {settings.showExtra && group("dpad", <div className="dpad-grid"><span/>{padButton("Up", "dpad-key")}<span/>{padButton("Left", "dpad-key")}<span/>{padButton("Right", "dpad-key")}<span/>{padButton("Down", "dpad-key")}<span/></div>)}
    {group("face", settings.showExtra ? <div className="face-grid"><span/>{padButton("Y", "face-y")}<span/>{padButton("X", "face-x")}<span/>{padButton("B", "face-b")}<span/>{padButton("A", "face-a")}<span/></div> : <div className="compact-action">{quickButtonIds.filter(id => settings.quickButtons.includes(id)).map(id => padButton(id, "", compactLabel(id)))}</div>)}
    {group("leftShoulder", <div className="shoulder-stack">{padButton("LT", "trigger", compactLabel("LT"))}{settings.showExtra && padButton("LB", "bumper")}</div>)}
    {group("rightShoulder", <div className="shoulder-stack">{padButton("RT", "trigger", compactLabel("RT"))}{settings.showExtra && padButton("RB", "bumper")}</div>)}
    {settings.showExtra && group("system", <div className="system-buttons">{padButton("Select")}{padButton("Start")}</div>)}
    {settings.showExtra && group("touchpad", <div className="mouse-touch-controls">
      <button type="button" className="mouse-click-button" aria-label="Hold left mouse button"
        onPointerDown={event => { if (edit) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); mouseButton(1, true); }}
        onPointerUp={() => mouseButton(1, false)} onPointerCancel={() => mouseButton(1, false)}>L</button>
      <div className="mouse-touchpad" aria-label="Mouse touchpad"
        onPointerDown={event => { if (edit) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); mouseRef.current = { x: event.clientX, y: event.clientY, moved: false }; }}
        onPointerMove={event => { const last = mouseRef.current; if (!last || !event.currentTarget.hasPointerCapture(event.pointerId)) return; const dx = event.clientX - last.x; const dy = event.clientY - last.y; if (Math.abs(dx) + Math.abs(dy) > 2) last.moved = true; mouseRef.current = { ...last, x: event.clientX, y: event.clientY }; send({ type: "pointer", dx, dy }); }}
        onPointerUp={() => { if (mouseRef.current && !mouseRef.current.moved && mouseButtonsRef.current === 0) { mouseButton(1, true); mouseTapTimer.current = window.setTimeout(() => { mouseButton(1, false); mouseTapTimer.current = null; }, 120); } mouseRef.current = null; }}
        onPointerCancel={() => { mouseRef.current = null; }}><MousePointer2 size={16}/><span>Trackpad</span></div>
      <button type="button" className="mouse-click-button" aria-label="Hold right mouse button"
        onPointerDown={event => { if (edit) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); mouseButton(2, true); }}
        onPointerUp={() => mouseButton(2, false)} onPointerCancel={() => mouseButton(2, false)}>R</button>
    </div>, "touchpad-group")}
  </div>;
}
