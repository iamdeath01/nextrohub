export const buttonIndex = {
  A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7,
  Select: 8, Start: 9, Up: 12, Down: 13, Left: 14, Right: 15,
} as const;

export const controlIds = [
  "leftUp", "leftDown", "leftLeft", "leftRight",
  "rightUp", "rightDown", "rightLeft", "rightRight",
  "Up", "Down", "Left", "Right", "A", "B", "X", "Y",
  "LB", "RB", "LT", "RT", "Select", "Start",
] as const;

export type ControlId = typeof controlIds[number];
export type Binding = string;
export type TouchMode = "keyboard" | "gamepad";
export type ScreenMode = "look" | "cursor";
export type RightStickMode = "mouse" | "keys";
export type TouchBindings = Record<ControlId, Binding>;
export type QuickButton = "A" | "B" | "X" | "Y";
export type TouchControlGroupId = "leftStick" | "rightStick" | "dpad" | "face" | "leftShoulder" | "rightShoulder" | "system" | "touchpad";
export type TouchPosition = { x: number; y: number };
export type TouchLayout = Record<TouchControlGroupId, TouchPosition>;
export type ButtonBehavior = "hold" | "toggle";
export type CustomTouchButton = { id: string; label: string; action: Binding; position: TouchPosition; behavior?: ButtonBehavior; dragLook?: boolean; size?: number };
export const colorControlIds = [...Object.keys(buttonIndex), "leftStick", "rightStick", "mouseLeft", "mouseRight"] as const;
export const buttonColorPresets = [["", "Default"], ["#64b5ff", "Blue"], ["#69dd9a", "Green"], ["#b497ff", "Purple"], ["#ff96ce", "Pink"], ["#ff7777", "Red"], ["#ffb264", "Orange"], ["#ffe075", "Yellow"], ["#ffffff", "White"]] as const;
export const maxLookSensitivity = 2000;
export type TouchSettings = { size: number; opacity: number; layout: TouchLayout; mode: TouchMode;
  screenMode: ScreenMode; showLookJoystick: boolean; rightStickMode: RightStickMode; sensitivity: number; bindings: TouchBindings; showExtra: boolean;
  aimSensitivity: number; verticalSensitivity: number; deadZone: number; floatingStick: boolean; sprintBinding: string;
  buttonPositions: Record<string, TouchPosition>; buttonSizes: Record<string, number>; aimBehavior: ButtonBehavior;
  quickButtons: QuickButton[]; customButtons: CustomTouchButton[]; buttonColors: Record<string, string> };
export type ScreenTouchSettings = Pick<TouchSettings, "screenMode" | "sensitivity" | "aimSensitivity" | "verticalSensitivity">;

export const maxCustomTouchButtons = 6;
export const maxCustomTouchButtonLabelLength = 12;

export const quickButtonIds: readonly QuickButton[] = ["Y", "X", "B", "A"];

export function defaultQuickButtons(gameTitle: string): QuickButton[] {
  if (/valorant/i.test(gameTitle)) return ["X", "Y"];
  if (/resident evil requiem|\bre9\b|pragmata/i.test(gameTitle)) return ["Y", "B", "A"];
  return ["Y", "B"];
}

export const bindingOptions = [
  ["None", "None"], ["MouseLeft", "Mouse left"], ["MouseRight", "Mouse right"], ["MouseMiddle", "Mouse middle"],
  ["Space", "Space"], ["Enter", "Enter"], ["Escape", "Escape"], ["Tab", "Tab"],
  ["ShiftLeft", "Shift"], ["ControlLeft", "Ctrl"],
  ["ArrowUp", "Arrow up"], ["ArrowDown", "Arrow down"],
  ["ArrowLeft", "Arrow left"], ["ArrowRight", "Arrow right"],
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map(letter => [`Key${letter}`, letter]),
  ..."0123456789".split("").map(digit => [`Digit${digit}`, digit]),
] as const;

const validBindings = new Set<string>(bindingOptions.map(([value]) => value));
const validCustomActions = new Set<string>(bindingOptions.map(([value]) => value).filter(value => value !== "None"));

const defaultLayout: TouchLayout = {
  leftStick: { x: 12, y: 77 },
  rightStick: { x: 69, y: 81 },
  dpad: { x: 32, y: 83 },
  face: { x: 81, y: 70 },
  leftShoulder: { x: 9, y: 31 },
  rightShoulder: { x: 91, y: 31 },
  system: { x: 50, y: 88 },
  touchpad: { x: 50, y: 72 },
};

export function touchProfileStorageKey(gameTitle: string): string {
  return `nextrohub:touch-controls:v5:${gameTitle.toLowerCase()}`;
}

export function defaultCustomButtonPosition(index: number): TouchPosition {
  const row = Math.floor(Math.max(0, index) / 3);
  const column = Math.max(0, index) % 3;
  return { x: 38 + column * 12, y: 76 + row * 10 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function normalizedPosition(value: unknown, fallback: TouchPosition): TouchPosition {
  if (!isRecord(value) || typeof value.x !== "number" || typeof value.y !== "number"
    || !Number.isFinite(value.x) || !Number.isFinite(value.y)) return { ...fallback };
  return { x: Math.max(6, Math.min(94, value.x)), y: Math.max(8, Math.min(92, value.y)) };
}

export function normalizeCustomButtons(saved: unknown): CustomTouchButton[] {
  if (!Array.isArray(saved)) return [];
  const result: CustomTouchButton[] = [];
  const ids = new Set<string>();
  for (const item of saved) {
    if (result.length >= maxCustomTouchButtons) break;
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id : "";
    const label = typeof item.label === "string" ? item.label.trim().slice(0, maxCustomTouchButtonLabelLength) : "";
    const action = typeof item.action === "string" ? item.action : "";
    if (!/^[a-zA-Z0-9_-]{1,50}$/.test(id) || ids.has(id) || !label || !validCustomActions.has(action)) continue;
    ids.add(id);
    result.push({ id, label, action, position: normalizedPosition(item.position, defaultCustomButtonPosition(result.length)),
      behavior: item.behavior === "toggle" ? "toggle" : "hold", dragLook: typeof item.dragLook === "boolean" ? item.dragLook : action === "MouseLeft" || action === "MouseRight",
      size: normalizedNumber(item.size, 65, 180, 100) });
  }
  return result;
}

export function defaultTouchSettings(gameTitle: string): TouchSettings {
  return {
    size: 90,
    opacity: 35,
    layout: Object.fromEntries(Object.entries(defaultLayout).map(([id, position]) => [id, { ...position }])) as TouchLayout,
    mode: "keyboard",
    screenMode: "look",
    showLookJoystick: false,
    rightStickMode: "mouse",
    sensitivity: 18,
    aimSensitivity: 0.55,
    verticalSensitivity: 1,
    deadZone: 0.2,
    floatingStick: true,
    sprintBinding: "None",
    aimBehavior: "toggle",
    buttonPositions: {},
    buttonSizes: {},
    bindings: defaultBindings(gameTitle),
    showExtra: false,
    quickButtons: defaultQuickButtons(gameTitle),
    customButtons: [],
    buttonColors: {},
  };
}

function normalizedLayout(saved: unknown, fallback: TouchLayout): TouchLayout {
  const layout = Object.fromEntries(Object.entries(fallback).map(([id, position]) => [id, { ...position }])) as TouchLayout;
  if (!isRecord(saved)) return layout;
  for (const id of Object.keys(defaultLayout) as TouchControlGroupId[]) {
    if (id in saved) layout[id] = normalizedPosition(saved[id], fallback[id]);
  }
  return layout;
}

function normalizedNumber(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(numeric) ? Math.max(min, Math.min(max, numeric)) : fallback;
}

export function normalizeTouchSettings(gameTitle: string, saved: unknown): TouchSettings {
  const base = defaultTouchSettings(gameTitle);
  if (!isRecord(saved)) return base;
  const savedQuickButtons = Array.isArray(saved.quickButtons) ? saved.quickButtons : null;
  return {
    size: normalizedNumber(saved.size, 65, 145, base.size),
    opacity: normalizedNumber(saved.opacity, 15, 100, base.opacity),
    layout: normalizedLayout(saved.layout, base.layout),
    mode: saved.mode === "gamepad" ? "gamepad" : "keyboard",
    screenMode: saved.screenMode === "cursor" ? "cursor" : "look",
    showLookJoystick: saved.showLookJoystick === true,
    rightStickMode: saved.rightStickMode === "keys" ? "keys" : "mouse",
    sensitivity: normalizedNumber(saved.sensitivity, 1, maxLookSensitivity, base.sensitivity),
    aimSensitivity: normalizedNumber(saved.aimSensitivity, 0.05, 2, base.aimSensitivity),
    verticalSensitivity: normalizedNumber(saved.verticalSensitivity, 0.1, 3, base.verticalSensitivity),
    deadZone: normalizedNumber(saved.deadZone, 0.05, 0.6, base.deadZone),
    floatingStick: saved.floatingStick !== false,
    sprintBinding: typeof saved.sprintBinding === "string" && validBindings.has(saved.sprintBinding) ? saved.sprintBinding : "None",
    aimBehavior: saved.aimBehavior === "hold" ? "hold" : "toggle",
    buttonPositions: Object.fromEntries(Object.keys(buttonIndex).filter(id => isRecord(saved.buttonPositions) && id in saved.buttonPositions)
      .map(id => [id, normalizedPosition((saved.buttonPositions as Record<string, unknown>)[id], defaultButtonPosition(id, normalizedLayout(saved.layout, base.layout)))])),
    buttonSizes: Object.fromEntries(colorControlIds.filter(id => isRecord(saved.buttonSizes) && id in saved.buttonSizes)
      .map(id => [id, normalizedNumber((saved.buttonSizes as Record<string, unknown>)[id], 65, 180, 100)])),
    bindings: normalizedBindings(gameTitle, saved.bindings),
    showExtra: saved.showExtra === true,
    quickButtons: savedQuickButtons
      ? quickButtonIds.filter(id => savedQuickButtons.includes(id)) : base.quickButtons,
    customButtons: normalizeCustomButtons(saved.customButtons),
    buttonColors: normalizeButtonColors(saved.buttonColors, normalizeCustomButtons(saved.customButtons)),
  };
}

export function normalizeButtonColors(saved: unknown, customButtons: readonly CustomTouchButton[]): Record<string, string> {
  if (!isRecord(saved)) return {};
  const allowed = new Set([...colorControlIds, ...customButtons.map(button => button.id)]);
  return Object.fromEntries(Object.entries(saved).filter(([id, value]) => allowed.has(id) && typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value))
    .map(([id, value]) => [id, (value as string).toLowerCase()]));
}

/** Menu cursor positions must never silently become gameplay camera input.
 * Layout, bindings, colours and speed persist; each session starts in Camera. */
export function touchSettingsForSession(gameTitle: string, saved: unknown): TouchSettings {
  return { ...normalizeTouchSettings(gameTitle, saved), screenMode: "look" };
}

export function screenLookGain(sensitivity: number): number {
  const normalized = Number.isFinite(sensitivity) ? Math.max(1, Math.min(maxLookSensitivity, sensitivity)) : 18;
  return normalized / 10;
}

/** Migrate old clusters to individual controls while retaining saved layouts. */
export function defaultButtonPosition(id: string, layout: TouchLayout): TouchPosition {
  if (id === "LT" || id === "LB") return { x: layout.leftShoulder.x, y: layout.leftShoulder.y + (id === "LB" ? 13 : 0) };
  if (id === "RT" || id === "RB") return { x: layout.rightShoulder.x, y: layout.rightShoulder.y + (id === "RB" ? 13 : 0) };
  const index = Math.max(0, ["Y", "X", "B", "A"].indexOf(id));
  return normalizedPosition({ x: layout.face.x + (index % 2) * 9 - 4, y: layout.face.y + Math.floor(index / 2) * 16 - 8 }, layout.face);
}

export function defaultBindings(gameTitle: string): TouchBindings {
  const bindings: TouchBindings = {
    leftUp: "KeyW", leftDown: "KeyS", leftLeft: "KeyA", leftRight: "KeyD",
    rightUp: "ArrowUp", rightDown: "ArrowDown", rightLeft: "ArrowLeft", rightRight: "ArrowRight",
    Up: "ArrowUp", Down: "ArrowDown", Left: "ArrowLeft", Right: "ArrowRight",
    A: "Space", B: "Escape", X: "KeyR", Y: "Enter",
    LB: "KeyQ", RB: "KeyE", LT: "MouseRight", RT: "MouseLeft",
    Select: "Tab", Start: "Enter",
  };
  if (/resident evil requiem|\bre9\b|pragmata/i.test(gameTitle)) {
    bindings.A = "Enter";
    bindings.Y = "KeyF";
  }
  if (/valorant/i.test(gameTitle)) {
    bindings.B = "ControlLeft";
    bindings.X = "KeyR";
    bindings.Y = "KeyF";
    bindings.LB = "KeyQ";
    bindings.RB = "KeyE";
    bindings.Start = "Escape";
  }
  return bindings;
}

export function normalizedBindings(gameTitle: string, saved: unknown): TouchBindings {
  const result = defaultBindings(gameTitle);
  if (!saved || typeof saved !== "object") return result;
  for (const id of controlIds) {
    const value = (saved as Record<string, unknown>)[id];
    if (typeof value === "string" && validBindings.has(value)) result[id] = value;
  }
  return result;
}

export function mappedInput(
  axes: readonly number[], buttons: readonly number[], bindings: TouchBindings,
  rightStickMode: RightStickMode,
  deadZone = 0.35,
): { keys: Set<string>; mouseButtons: number } {
  const active = new Set<ControlId>();
  for (const [id, index] of Object.entries(buttonIndex) as [keyof typeof buttonIndex, number][]) {
    if ((buttons[index] || 0) > 0.5) active.add(id);
  }
  if ((axes[0] || 0) < -deadZone) active.add("leftLeft");
  if ((axes[0] || 0) > deadZone) active.add("leftRight");
  if ((axes[1] || 0) < -deadZone) active.add("leftUp");
  if ((axes[1] || 0) > deadZone) active.add("leftDown");
  if (rightStickMode === "keys") {
    if ((axes[2] || 0) < -0.35) active.add("rightLeft");
    if ((axes[2] || 0) > 0.35) active.add("rightRight");
    if ((axes[3] || 0) < -0.35) active.add("rightUp");
    if ((axes[3] || 0) > 0.35) active.add("rightDown");
  }
  const keys = new Set<string>();
  let mouseButtons = 0;
  for (const id of active) {
    const binding = bindings[id];
    if (binding === "MouseLeft") mouseButtons |= 1;
    else if (binding === "MouseRight") mouseButtons |= 2;
    else if (binding === "MouseMiddle") mouseButtons |= 4;
    else if (validBindings.has(binding) && binding !== "None") keys.add(binding);
  }
  return { keys, mouseButtons };
}

export type MappedTouchInput = { keys: Set<string>; mouseButtons: number };

export function customButtonInput(buttons: readonly CustomTouchButton[], pressedIds: ReadonlySet<string>): MappedTouchInput {
  const keys = new Set<string>();
  let mouseButtons = 0;
  for (const button of buttons) {
    if (!pressedIds.has(button.id)) continue;
    if (button.action === "MouseLeft") mouseButtons |= 1;
    else if (button.action === "MouseRight") mouseButtons |= 2;
    else if (button.action === "MouseMiddle") mouseButtons |= 4;
    else if (validCustomActions.has(button.action)) keys.add(button.action);
  }
  return { keys, mouseButtons };
}

export function mergeTouchInput(base: MappedTouchInput, custom: MappedTouchInput): MappedTouchInput {
  return { keys: new Set([...base.keys, ...custom.keys]), mouseButtons: base.mouseButtons | custom.mouseButtons };
}
