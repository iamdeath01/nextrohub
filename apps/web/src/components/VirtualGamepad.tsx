"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Grip, MousePointer2, RotateCcw, Settings2, Trash2, X } from "lucide-react";
import { gamepadMessage, type InputMessage } from "@/lib/input";
import { bindingOptions, buttonColorPresets, buttonIndex, colorControlIds, controlIds, customButtonInput, defaultCustomButtonPosition, defaultTouchSettings, mappedInput, mergeTouchInput,
  maxCustomTouchButtonLabelLength, maxCustomTouchButtons, maxLookSensitivity, touchSettingsForSession, quickButtonIds, touchProfileStorageKey, type CustomTouchButton, type RightStickMode, type ScreenMode, type ScreenTouchSettings, type TouchControlGroupId, type TouchPosition, type TouchSettings, type TouchMode } from "@/lib/touchProfile";
import type { VideoFit } from "@/lib/videoGeometry";

function readSettings(storageKey: string, gameTitle: string): TouchSettings {
  try { return touchSettingsForSession(gameTitle, JSON.parse(localStorage.getItem(storageKey) || "null")); }
  catch { return defaultTouchSettings(gameTitle); }
}

function newButtonId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? `custom-${crypto.randomUUID()}`
    : `custom-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function VirtualGamepad({ send, show, onToggle, gameTitle, tapAction, onTapActionChange, fit, onFitChange, onScreenSettingsChange, onConfigure, overlayStyle }: { send: (message: InputMessage) => void; show: boolean; onToggle: () => void; gameTitle: string; tapAction: string; onTapActionChange: (action: string) => void; fit: VideoFit; onFitChange: (fit: VideoFit) => void; onScreenSettingsChange?: (settings: ScreenTouchSettings) => void; onConfigure?: () => void; overlayStyle?: CSSProperties }) {
  const storageKey = touchProfileStorageKey(gameTitle);
  const rootRef = useRef<HTMLDivElement>(null);
  const axesRef = useRef([0, 0, 0, 0]);
  const buttonsRef = useRef(Array(17).fill(0) as number[]);
  const buttonDownAt = useRef(new Map<number, number>());
  const buttonReleaseTimers = useRef(new Map<number, number>());
  const customButtonsDown = useRef(new Set<string>());
  const customButtonDownAt = useRef(new Map<string, number>());
  const customButtonReleaseTimers = useRef(new Map<string, number>());
  const [settings, setSettings] = useState<TouchSettings>(() => defaultTouchSettings(gameTitle));
  const [loadedStorageKey, setLoadedStorageKey] = useState<string | null>(null);
  const [panel, setPanel] = useState(false);
  const [edit, setEdit] = useState(false);
  const [positioningButtonId, setPositioningButtonId] = useState<string | null>(null);
  const [newButtonLabel, setNewButtonLabel] = useState("");
  const [newButtonAction, setNewButtonAction] = useState("KeyF");
  const [colorControl, setColorControl] = useState("RT");
  const [editingCustomButton, setEditingCustomButton] = useState<string | null>(null);
  const [customButtonDraft, setCustomButtonDraft] = useState<{ label: string; action: string } | null>(null);
  const [sticks, setSticks] = useState({ leftStick: { x: 0, y: 0 }, rightStick: { x: 0, y: 0 } });
  const mouseRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const mouseButtonsRef = useRef(0);
  const mappedMouseRef = useRef(0);
  const sentMouseRef = useRef(0);
  const sentKeysRef = useRef(new Set<string>());
  const mouseTapTimer = useRef<number | null>(null);
  const screenSettingsCallbackRef = useRef(onScreenSettingsChange);
  const lastReportedScreenSettings = useRef<{ storageKey: string; settings: ScreenTouchSettings } | null>(null);
  const rightStickVisible = settings.mode === "gamepad" || settings.showLookJoystick;
  screenSettingsCallbackRef.current = onScreenSettingsChange;
  useEffect(() => { if (panel || edit) onConfigure?.(); }, [panel, edit, onConfigure]);

  useEffect(() => { setSettings(readSettings(storageKey, gameTitle)); setLoadedStorageKey(storageKey); }, [storageKey, gameTitle]);
  useEffect(() => { if (loadedStorageKey === storageKey) { try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch { /* Keep controls usable when storage is unavailable. */ } } }, [settings, loadedStorageKey, storageKey]);
  useEffect(() => {
    if (loadedStorageKey !== storageKey) return;
    const reported = { screenMode: settings.screenMode, sensitivity: settings.sensitivity };
    const previous = lastReportedScreenSettings.current;
    if (previous?.storageKey === storageKey && previous.settings.screenMode === reported.screenMode && previous.settings.sensitivity === reported.sensitivity) return;
    lastReportedScreenSettings.current = { storageKey, settings: reported };
    screenSettingsCallbackRef.current?.(reported);
  }, [loadedStorageKey, storageKey, settings.screenMode, settings.sensitivity]);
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
    const mapped = settings.mode === "gamepad"
      ? { keys: new Set<string>(), mouseButtons: 0 }
      : mappedInput(axesRef.current, buttonsRef.current, settings.bindings, settings.rightStickMode);
    const custom = customButtonInput(settings.customButtons, customButtonsDown.current);
    const next = mergeTouchInput(mapped, custom);
    for (const code of sentKeysRef.current) if (!next.keys.has(code)) send({ type: "key", code, down: false });
    for (const code of next.keys) if (!sentKeysRef.current.has(code)) send({ type: "key", code, down: true });
    sentKeysRef.current = next.keys;
    mappedMouseRef.current = next.mouseButtons;
    syncMouse();
    if (settings.mode === "gamepad") send(gamepadMessage(axesRef.current, buttonsRef.current));
  }, [send, settings.mode, settings.bindings, settings.rightStickMode, settings.customButtons, syncMouse]);
  useEffect(() => { emit(); }, [emit]);
  useEffect(() => () => {
    for (const timer of buttonReleaseTimers.current.values()) window.clearTimeout(timer);
    buttonReleaseTimers.current.clear();
    for (const timer of customButtonReleaseTimers.current.values()) window.clearTimeout(timer);
    customButtonReleaseTimers.current.clear();
    customButtonsDown.current.clear();
    customButtonDownAt.current.clear();
    if (mouseTapTimer.current !== null) window.clearTimeout(mouseTapTimer.current);
    releaseKeys();
    send(gamepadMessage([0, 0, 0, 0], Array(17).fill(0)));
    send({ type: "mouse", dx: 0, dy: 0, buttons: 0 });
  }, [send, releaseKeys]);
  useEffect(() => {
    if (!show) {
      for (const timer of buttonReleaseTimers.current.values()) window.clearTimeout(timer);
      buttonReleaseTimers.current.clear();
      for (const timer of customButtonReleaseTimers.current.values()) window.clearTimeout(timer);
      customButtonReleaseTimers.current.clear();
      customButtonsDown.current.clear();
      customButtonDownAt.current.clear();
      if (mouseTapTimer.current !== null) window.clearTimeout(mouseTapTimer.current);
      mouseTapTimer.current = null;
      buttonDownAt.current.clear();
      axesRef.current = [0, 0, 0, 0];
      buttonsRef.current = Array(17).fill(0);
      mouseButtonsRef.current = 0;
      mappedMouseRef.current = 0;
      sentMouseRef.current = 0;
      setSticks({ leftStick: { x: 0, y: 0 }, rightStick: { x: 0, y: 0 } });
      setEdit(false);
      setPanel(false);
      setPositioningButtonId(null);
      releaseKeys();
      send(gamepadMessage(axesRef.current, buttonsRef.current));
      send({ type: "mouse", dx: 0, dy: 0, buttons: 0 });
    }
  }, [show, send, releaseKeys]);
  useEffect(() => {
    if (!show || !rightStickVisible) return;
    const timer = window.setInterval(() => {
      const x = axesRef.current[2], y = axesRef.current[3];
      if (Math.abs(x) <= 0.08 && Math.abs(y) <= 0.08) return;
      if (settings.mode === "keyboard" && settings.rightStickMode === "mouse") {
        send({ type: "pointer", dx: x * settings.sensitivity, dy: y * settings.sensitivity });
      } else if (settings.mode === "gamepad") send(gamepadMessage(axesRef.current, buttonsRef.current));
    }, 33);
    return () => window.clearInterval(timer);
  }, [show, rightStickVisible, send, settings.mode, settings.rightStickMode, settings.sensitivity]);

  const setAxis = useCallback((index: number, value: number) => { axesRef.current[index] = value; emit(); }, [emit]);
  const setButton = useCallback((index: number, down: boolean) => { buttonsRef.current[index] = down ? 1 : 0; emit(); }, [emit]);
  const resetOutputs = useCallback(() => {
    for (const timer of buttonReleaseTimers.current.values()) window.clearTimeout(timer);
    buttonReleaseTimers.current.clear();
    for (const timer of customButtonReleaseTimers.current.values()) window.clearTimeout(timer);
    customButtonReleaseTimers.current.clear();
    buttonDownAt.current.clear();
    customButtonDownAt.current.clear();
    customButtonsDown.current.clear();
    if (mouseTapTimer.current !== null) window.clearTimeout(mouseTapTimer.current);
    mouseTapTimer.current = null;
    mouseRef.current = null;
    axesRef.current = [0, 0, 0, 0];
    buttonsRef.current = Array(17).fill(0);
    mouseButtonsRef.current = 0;
    mappedMouseRef.current = 0;
    releaseKeys();
    syncMouse();
    send(gamepadMessage(axesRef.current, buttonsRef.current));
    setSticks({ leftStick: { x: 0, y: 0 }, rightStick: { x: 0, y: 0 } });
  }, [releaseKeys, syncMouse, send]);
  useEffect(() => {
    const release = () => resetOutputs();
    const onVisibilityChange = () => { if (document.visibilityState !== "visible") release(); };
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [resetOutputs]);
  const mouseButton = (bit: number, down: boolean) => {
    mouseButtonsRef.current = down ? mouseButtonsRef.current | bit : mouseButtonsRef.current & ~bit;
    syncMouse();
  };

  function pressCustomButton(id: string) {
    const prior = customButtonReleaseTimers.current.get(id);
    if (prior !== undefined) window.clearTimeout(prior);
    customButtonReleaseTimers.current.delete(id);
    customButtonDownAt.current.set(id, performance.now());
    customButtonsDown.current.add(id);
    emit();
  }

  function releaseCustomButton(id: string, cancelled = false) {
    const pressedAt = customButtonDownAt.current.get(id);
    // Pointer-up is followed by lost-pointer-capture in browsers. Preserve the
    // short tap timer started by pointer-up instead of releasing it early.
    if (pressedAt === undefined) return;
    const prior = customButtonReleaseTimers.current.get(id);
    if (prior !== undefined) window.clearTimeout(prior);
    customButtonReleaseTimers.current.delete(id);
    const held = performance.now() - pressedAt;
    customButtonDownAt.current.delete(id);
    const delay = cancelled ? 0 : Math.max(0, 120 - held);
    const release = () => { customButtonsDown.current.delete(id); emit(); };
    if (delay === 0) release();
    else customButtonReleaseTimers.current.set(id, window.setTimeout(() => {
      customButtonReleaseTimers.current.delete(id);
      release();
    }, delay));
  }

  function releaseButton(index: number, cancelled = false) {
    const pressedAt = buttonDownAt.current.get(index);
    if (pressedAt === undefined) return;
    const prior = buttonReleaseTimers.current.get(index);
    if (prior !== undefined) window.clearTimeout(prior);
    buttonReleaseTimers.current.delete(index);
    const held = performance.now() - pressedAt;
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

  function pointAtPointer(event: React.PointerEvent<HTMLDivElement>): TouchPosition | null {
    if (!rootRef.current) return null;
    const rect = rootRef.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: Math.max(6, Math.min(94, ((event.clientX - rect.left) / rect.width) * 100)),
      y: Math.max(8, Math.min(92, ((event.clientY - rect.top) / rect.height) * 100)),
    };
  }

  function setGroupPosition(id: TouchControlGroupId, event: React.PointerEvent<HTMLDivElement>) {
    if (!edit || !rootRef.current) return;
    const position = pointAtPointer(event);
    if (position) setSettings(current => ({ ...current, layout: { ...current.layout, [id]: position } }));
  }

  function beginGroupMove(id: TouchControlGroupId, event: React.PointerEvent<HTMLDivElement>) {
    if (!edit || !rootRef.current) return;
    event.preventDefault();
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Position sliders remain available if capture is unavailable. */ }
    setGroupPosition(id, event);
  }

  function moveGroup(id: TouchControlGroupId, event: React.PointerEvent<HTMLDivElement>) {
    if (!edit || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    setGroupPosition(id, event);
  }

  function setCustomButtonPosition(id: string, event: React.PointerEvent<HTMLDivElement>) {
    if (!edit || !rootRef.current) return;
    const position = pointAtPointer(event);
    if (position) setSettings(current => ({ ...current, customButtons: current.customButtons.map(button => button.id === id ? { ...button, position } : button) }));
  }

  function beginCustomButtonMove(id: string, event: React.PointerEvent<HTMLDivElement>) {
    if (!edit || !rootRef.current) return;
    event.preventDefault();
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Position sliders remain available if capture is unavailable. */ }
    setCustomButtonPosition(id, event);
  }

  function moveCustomButton(id: string, event: React.PointerEvent<HTMLDivElement>) {
    if (!edit || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    setCustomButtonPosition(id, event);
  }

  function endPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function group(id: TouchControlGroupId, child: React.ReactNode, extraClass = "") {
    const position = settings.layout[id];
    return <div key={id} className={`pad-group ${extraClass} ${edit ? "pad-editable" : ""}`} style={{ left: `${position.x}%`, top: `${position.y}%` }} data-group={id}
      onPointerDown={event => beginGroupMove(id, event)}
      onPointerMove={event => moveGroup(id, event)} onPointerUp={endPointerMove} onPointerCancel={endPointerMove}>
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
    return group(id, <div className="joystick" style={controlColorStyle(id)} aria-label={id === "leftStick" ? "Left stick" : "Right stick"}
      onPointerDown={event => { if (edit) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); update(event); }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) update(event); }}
      onPointerUp={() => { if (!edit) release(); }} onPointerCancel={() => { if (!edit) release(); }} onLostPointerCapture={() => { if (!edit) release(); }}>
      <div className="joystick-knob" style={{ ...controlColorStyle(id), transform: `translate(${value.x * 26}px, ${value.y * 26}px)` }} />
    </div>, "stick-group");
  }

  function padButton(label: keyof typeof buttonIndex, className = "", display: string = label) {
    return <button type="button" key={label} className={`pad-button ${className}`} style={controlColorStyle(label)} aria-label={label}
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
      onPointerCancel={() => releaseButton(buttonIndex[label], true)}
      onLostPointerCapture={() => releaseButton(buttonIndex[label], true)}>{display}</button>;
  }

  const compactLabel = (id: keyof typeof buttonIndex) => {
    if (settings.mode !== "keyboard") return id;
    const binding = settings.bindings[id];
    if (binding === "MouseLeft") return "Click";
    if (binding === "MouseRight") return "Aim";
    if (binding === "MouseMiddle") return "Middle";
    if (binding.startsWith("Key")) return binding.slice(3);
    return binding === "None" ? "—" : binding;
  };

  function controlColorStyle(id: string): CSSProperties | undefined {
    const color = settings.buttonColors[id];
    return color ? { background: `${color}70`, borderColor: color, color: "#ffffff" } : undefined;
  }

  function setControlColor(color: string) {
    setSettings(current => {
      const buttonColors = { ...current.buttonColors };
      if (color) buttonColors[colorControl] = color;
      else delete buttonColors[colorControl];
      return { ...current, buttonColors };
    });
  }

  function addCustomButton(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const label = newButtonLabel.trim().slice(0, maxCustomTouchButtonLabelLength);
    if (!label || settings.customButtons.length >= maxCustomTouchButtons) return;
    const id = newButtonId();
    setSettings(current => ({ ...current, customButtons: [...current.customButtons, {
      id, label, action: newButtonAction, position: defaultCustomButtonPosition(current.customButtons.length),
    }] }));
    setNewButtonLabel("");
    resetOutputs();
    setPanel(false);
    setEdit(true);
    setPositioningButtonId(id);
  }

  function startPositioning(buttonId: string | null = null) {
    resetOutputs();
    setPositioningButtonId(buttonId);
    setPanel(false);
    setEdit(true);
  }

  function finishPositioning() {
    resetOutputs();
    setEdit(false);
    setPositioningButtonId(null);
  }

  function updateCustomButtonAxis(id: string, axis: keyof TouchPosition, value: number) {
    setSettings(current => ({ ...current, customButtons: current.customButtons.map(button => button.id === id
      ? { ...button, position: { ...button.position, [axis]: value } }
      : button) }));
  }

  function beginCustomButtonEdit(button: CustomTouchButton) {
    setEditingCustomButton(button.id);
    setCustomButtonDraft({ label: button.label, action: button.action });
  }

  function saveCustomButtonEdit(id: string) {
    if (!customButtonDraft) return;
    const label = customButtonDraft.label.trim().slice(0, maxCustomTouchButtonLabelLength);
    if (!label || customButtonDraft.action === "None") return;
    setSettings(current => ({ ...current, customButtons: current.customButtons.map(button =>
      button.id === id ? { ...button, label, action: customButtonDraft.action } : button) }));
    setEditingCustomButton(null);
    setCustomButtonDraft(null);
  }

  function removeCustomButton(id: string) {
    const timer = customButtonReleaseTimers.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    customButtonReleaseTimers.current.delete(id);
    customButtonDownAt.current.delete(id);
    customButtonsDown.current.delete(id);
    emit();
    setSettings(current => {
      const buttonColors = { ...current.buttonColors };
      delete buttonColors[id];
      return { ...current, buttonColors, customButtons: current.customButtons.filter(button => button.id !== id) };
    });
    if (colorControl === id) setColorControl("RT");
    if (positioningButtonId === id) setPositioningButtonId(null);
    if (editingCustomButton === id) { setEditingCustomButton(null); setCustomButtonDraft(null); }
  }

  if (!show) return <button className="touch-show-button" onClick={onToggle}><Settings2 size={17}/> Show touch controls</button>;

  return <div ref={rootRef} className={`virtual-gamepad is-picture-area ${edit ? "is-editing" : ""}`} style={{ ["--pad-scale" as string]: settings.size / 100, ["--pad-opacity" as string]: settings.opacity / 100, ...overlayStyle }}
    onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) resetOutputs(); }}
    onPointerDown={event => { if (edit) { if (event.target === event.currentTarget) event.preventDefault(); event.stopPropagation(); } }}
    onPointerMove={event => { if (edit) event.stopPropagation(); }}
    onPointerUp={event => { if (edit) event.stopPropagation(); }}
    onPointerCancel={event => { if (edit) event.stopPropagation(); }}>
    <div className="pad-settings-bar" onPointerDown={event => event.stopPropagation()}>
      <button type="button" className="pad-screen-toggle" onClick={() => { resetOutputs(); setSettings(current => ({ ...current, screenMode: current.screenMode === "look" ? "cursor" : "look" })); }}
        aria-label={settings.screenMode === "look" ? "Switch to menu cursor" : "Switch to swipe camera"} title={settings.screenMode === "look" ? "Swipe anywhere to turn the camera; lift to reposition" : "Direct cursor for menus; switch to Camera to look around"}>
        {settings.screenMode === "look" ? "Camera" : "Menus"}
      </button>
      <button type="button" onClick={() => { resetOutputs(); setPanel(!panel); setEdit(false); setPositioningButtonId(null); }} aria-label="Touch control settings"><Settings2 size={17}/></button>
      <button type="button" onClick={() => { resetOutputs(); onToggle(); }} aria-label="Hide touch controls"><X size={17}/></button>
    </div>
    {panel && <div className="pad-settings-panel" onPointerDown={event => event.stopPropagation()}>
      <strong>Touch controls · {gameTitle}</strong>
      <div className="pad-screen-settings">
        <label>Screen gestures <select aria-label="Screen gestures" value={settings.screenMode} onChange={event => setSettings(current => ({ ...current, screenMode: event.target.value as ScreenMode }))}>
          <option value="look">Camera · swipe to look</option><option value="cursor">Menus · point and click</option>
        </select></label>
        <label>{settings.screenMode === "look" ? "Look speed" : "Swipe speed"}<span>{settings.sensitivity}</span><input aria-label={settings.screenMode === "look" ? "Look speed" : "Swipe speed"} type="range" min="1" max={maxLookSensitivity} value={settings.sensitivity} onChange={event => setSettings(current => ({ ...current, sensitivity: Number(event.target.value) }))}/></label>
        <label>Exact speed<input aria-label="Exact look speed" type="number" min="1" max={maxLookSensitivity} value={settings.sensitivity} onChange={event => { const value = Number(event.target.value); if (Number.isFinite(value)) setSettings(current => ({ ...current, sensitivity: Math.max(1, Math.min(maxLookSensitivity, value)) })); }}/></label>
        <p className="pad-settings-help">Swipe to turn. Lift your finger, return it to a comfortable position, then swipe again. Lifting never changes the camera. Use Menus only for direct clicks.</p>
        {settings.mode === "keyboard" && <label className="pad-extra-toggle">{settings.rightStickMode === "mouse" && settings.screenMode === "look" ? "Show look joystick" : "Show right joystick"}<input type="checkbox" checked={settings.showLookJoystick} onChange={event => { resetOutputs(); setSettings(current => ({ ...current, showLookJoystick: event.target.checked })); }}/></label>}
      </div>
      <details className="pad-colors"><summary>Button colours</summary>
        <label>Choose a control<select aria-label="Control to colour" value={colorControl} onChange={event => setColorControl(event.target.value)}>
          {colorControlIds.map(id => <option key={id} value={id}>{id === "leftStick" ? "Movement joystick" : id === "rightStick" ? "Optional look joystick" : id === "mouseLeft" ? "Trackpad left click" : id === "mouseRight" ? "Trackpad right click" : `${id} · ${compactLabel(id as keyof typeof buttonIndex)}`}</option>)}
          {settings.customButtons.map(button => <option key={button.id} value={button.id}>{button.label} · custom button</option>)}
        </select></label>
        <label>Colour<select aria-label="Button colour preset" value={buttonColorPresets.some(([color]) => color === (settings.buttonColors[colorControl] || "")) ? settings.buttonColors[colorControl] || "" : "custom"} onChange={event => { if (event.target.value !== "custom") setControlColor(event.target.value); }}>
          {buttonColorPresets.map(([color, name]) => <option key={name} value={color}>{name}</option>)}<option value="custom">Custom</option>
        </select></label>
        <label>Custom colour<input aria-label="Custom button colour" type="color" value={settings.buttonColors[colorControl] || "#69dd9a"} onChange={event => setControlColor(event.target.value)}/></label>
        <p className="pad-settings-help">Each control keeps its own colour. Your layout and colours are saved for this game.</p>
      </details>
      <details className="pad-custom-controls"><summary>Custom buttons · {settings.customButtons.length}/{maxCustomTouchButtons}</summary>
        <form className="pad-custom-form" onSubmit={addCustomButton}>
          <label>Label<input aria-label="New custom button label" value={newButtonLabel} maxLength={maxCustomTouchButtonLabelLength} onChange={event => setNewButtonLabel(event.target.value)} placeholder="e.g. Dodge"/></label>
          <label>Action<select aria-label="New custom button action" value={newButtonAction} onChange={event => setNewButtonAction(event.target.value)}>
            {bindingOptions.filter(([value]) => value !== "None").map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select></label>
          <button type="submit" disabled={!newButtonLabel.trim() || settings.customButtons.length >= maxCustomTouchButtons}>Add button</button>
        </form>
        {settings.customButtons.map(button => <div className="pad-custom-row" key={button.id}>
          {editingCustomButton === button.id && customButtonDraft ? <>
            <label>Label<input aria-label={`Edit ${button.label} label`} maxLength={maxCustomTouchButtonLabelLength} value={customButtonDraft.label} onChange={event => setCustomButtonDraft(current => current ? { ...current, label: event.target.value } : current)}/></label>
            <label>Action<select aria-label={`Edit ${button.label} action`} value={customButtonDraft.action} onChange={event => setCustomButtonDraft(current => current ? { ...current, action: event.target.value } : current)}>
              {bindingOptions.filter(([value]) => value !== "None").map(([value, text]) => <option key={value} value={value}>{text}</option>)}
            </select></label>
            <div><button type="button" onClick={() => saveCustomButtonEdit(button.id)}>Save</button><button type="button" onClick={() => { setEditingCustomButton(null); setCustomButtonDraft(null); }}>Cancel</button></div>
          </> : <>
            <span><strong>{button.label}</strong><small>{bindingOptions.find(([value]) => value === button.action)?.[1] || button.action}</small></span>
            <button type="button" onClick={() => startPositioning(button.id)}>Position</button>
            <button type="button" onClick={() => beginCustomButtonEdit(button)}>Edit</button>
            <button type="button" aria-label={`Delete ${button.label}`} onClick={() => removeCustomButton(button.id)}><Trash2 size={14}/></button>
          </>}
          <details className="pad-custom-position"><summary>Adjust position</summary>
            <label>X position <span>{Math.round(button.position.x)}%</span><input aria-label={`${button.label} horizontal position`} type="range" min="6" max="94" value={button.position.x} onChange={event => updateCustomButtonAxis(button.id, "x", Number(event.target.value))}/></label>
            <label>Y position <span>{Math.round(button.position.y)}%</span><input aria-label={`${button.label} vertical position`} type="range" min="8" max="92" value={button.position.y} onChange={event => updateCustomButtonAxis(button.id, "y", Number(event.target.value))}/></label>
          </details>
        </div>)}
      </details>
      <label>Screen fit <select aria-label="Screen fit" value={fit} onChange={event => onFitChange(event.target.value as VideoFit)}>
        <option value="contain">Fit whole game</option><option value="cover">Fill screen (crops edges)</option>
      </select></label>
      {fit === "cover" && <p className="pad-settings-help">Fill screen zooms in and may hide game menus or edge UI.</p>}
      <label>Input mode <select aria-label="Touch input mode" value={settings.mode} onChange={event => { resetOutputs(); setSettings(current => ({ ...current, mode: event.target.value as TouchMode })); }}>
        <option value="keyboard">Keyboard + mouse</option><option value="gamepad">Xbox controller</option>
      </select></label>
      {settings.mode === "gamepad" && <p className="pad-settings-help">Xbox mode needs a virtual controller installed on the PC.</p>}
      {settings.mode === "keyboard" && <>
        <label>Tap picture <select aria-label="Tap picture binding" value={tapAction} onChange={event => onTapActionChange(event.target.value)}>
          {bindingOptions.filter(([value]) => value !== "MouseMiddle").map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select></label>
        <label>Right stick <select aria-label="Right stick mode" value={settings.rightStickMode} onChange={event => { resetOutputs(); setSettings(current => ({ ...current, rightStickMode: event.target.value as RightStickMode })); }}>
          <option value="mouse">Move mouse</option><option value="keys">Use mapped keys</option>
        </select></label>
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
      <div className="pad-settings-actions"><button type="button" onClick={() => startPositioning()}>{edit ? "Done" : "Move buttons"}</button><button type="button" onClick={() => { resetOutputs(); setSettings(defaultTouchSettings(gameTitle)); }}><RotateCcw size={14}/> Reset</button></div>
    </div>}
    {edit && <div className="pad-position-banner" role="status"><div><strong>Drag buttons to place them</strong>
      {positioningButtonId && <small>Highlighted: {settings.customButtons.find(button => button.id === positioningButtonId)?.label || "new button"}</small>}
    </div><button type="button" className="pad-edit-done" onClick={finishPositioning}>Done</button></div>}
    {settings.customButtons.map(button => <div key={button.id} className={`pad-group custom-pad-group ${edit ? "pad-editable" : ""} ${positioningButtonId === button.id ? "is-position-target" : ""}`} style={{ left: `${button.position.x}%`, top: `${button.position.y}%` }}
      data-custom-button={button.id} onPointerDown={event => beginCustomButtonMove(button.id, event)}
      onPointerMove={event => moveCustomButton(button.id, event)} onPointerUp={endPointerMove} onPointerCancel={endPointerMove}>
      {edit && <span className="pad-drag-label"><Grip size={12}/> Drag</span>}
      <button type="button" className="pad-button custom-pad-button" style={controlColorStyle(button.id)} aria-label={`${button.label}, ${button.action}`} title={`${button.label}: ${button.action}`}
        onPointerDown={event => { if (edit) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); pressCustomButton(button.id); }}
        onPointerUp={() => { if (!edit) releaseCustomButton(button.id); }} onPointerCancel={() => releaseCustomButton(button.id, true)}
        onLostPointerCapture={() => releaseCustomButton(button.id, true)}>{button.label}</button>
    </div>)}
    {stick("leftStick", 0)}
    {rightStickVisible && stick("rightStick", 2)}
    {settings.showExtra && group("dpad", <div className="dpad-grid"><span/>{padButton("Up", "dpad-key")}<span/>{padButton("Left", "dpad-key")}<span/>{padButton("Right", "dpad-key")}<span/>{padButton("Down", "dpad-key")}<span/></div>)}
    {group("face", settings.showExtra ? <div className="face-grid"><span/>{padButton("Y", "face-y")}<span/>{padButton("X", "face-x")}<span/>{padButton("B", "face-b")}<span/>{padButton("A", "face-a")}<span/></div> : <div className="compact-action">{quickButtonIds.filter(id => settings.quickButtons.includes(id)).map(id => padButton(id, "", compactLabel(id)))}</div>)}
    {group("leftShoulder", <div className="shoulder-stack">{padButton("LT", "trigger", compactLabel("LT"))}{settings.showExtra && padButton("LB", "bumper")}</div>)}
    {group("rightShoulder", <div className="shoulder-stack">{padButton("RT", "trigger", compactLabel("RT"))}{settings.showExtra && padButton("RB", "bumper")}</div>)}
    {settings.showExtra && group("system", <div className="system-buttons">{padButton("Select")}{padButton("Start")}</div>)}
    {settings.showExtra && group("touchpad", <div className="mouse-touch-controls">
      <button type="button" className="mouse-click-button" style={controlColorStyle("mouseLeft")} aria-label="Hold left mouse button"
        onPointerDown={event => { if (edit) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); mouseButton(1, true); }}
        onPointerUp={() => { if (!edit) mouseButton(1, false); }} onPointerCancel={() => { if (!edit) mouseButton(1, false); }}>L</button>
      <div className="mouse-touchpad" aria-label="Mouse touchpad"
        onPointerDown={event => { if (edit) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); mouseRef.current = { x: event.clientX, y: event.clientY, moved: false }; }}
        onPointerMove={event => { const last = mouseRef.current; if (!last || !event.currentTarget.hasPointerCapture(event.pointerId)) return; const dx = event.clientX - last.x; const dy = event.clientY - last.y; if (Math.abs(dx) + Math.abs(dy) > 2) last.moved = true; mouseRef.current = { ...last, x: event.clientX, y: event.clientY }; send({ type: "pointer", dx, dy }); }}
        onPointerUp={() => { if (mouseRef.current && !mouseRef.current.moved && mouseButtonsRef.current === 0) { mouseButton(1, true); mouseTapTimer.current = window.setTimeout(() => { mouseButton(1, false); mouseTapTimer.current = null; }, 120); } mouseRef.current = null; }}
        onPointerCancel={() => { mouseRef.current = null; }}><MousePointer2 size={16}/><span>Trackpad</span></div>
      <button type="button" className="mouse-click-button" style={controlColorStyle("mouseRight")} aria-label="Hold right mouse button"
        onPointerDown={event => { if (edit) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); mouseButton(2, true); }}
        onPointerUp={() => { if (!edit) mouseButton(2, false); }} onPointerCancel={() => { if (!edit) mouseButton(2, false); }}>R</button>
    </div>, "touchpad-group")}
  </div>;
}
