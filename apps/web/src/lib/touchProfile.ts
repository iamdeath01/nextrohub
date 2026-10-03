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
export type RightStickMode = "mouse" | "keys";
export type TouchBindings = Record<ControlId, Binding>;
export type QuickButton = "A" | "B" | "X" | "Y";

export const quickButtonIds: readonly QuickButton[] = ["Y", "X", "B", "A"];

export function defaultQuickButtons(gameTitle: string): QuickButton[] {
  if (/valorant/i.test(gameTitle)) return ["X", "Y"];
  if (/resident evil requiem|\bre9\b|pragmata/i.test(gameTitle)) return ["Y", "B", "A"];
  return ["Y", "B"];
}

export const bindingOptions = [
  ["None", "None"], ["MouseLeft", "Mouse left"], ["MouseRight", "Mouse right"],
  ["Space", "Space"], ["Enter", "Enter"], ["Escape", "Escape"], ["Tab", "Tab"],
  ["ShiftLeft", "Shift"], ["ControlLeft", "Ctrl"],
  ["ArrowUp", "Arrow up"], ["ArrowDown", "Arrow down"],
  ["ArrowLeft", "Arrow left"], ["ArrowRight", "Arrow right"],
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map(letter => [`Key${letter}`, letter]),
  ..."0123456789".split("").map(digit => [`Digit${digit}`, digit]),
] as const;

const validBindings = new Set<string>(bindingOptions.map(([value]) => value));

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
): { keys: Set<string>; mouseButtons: number } {
  const active = new Set<ControlId>();
  for (const [id, index] of Object.entries(buttonIndex) as [keyof typeof buttonIndex, number][]) {
    if ((buttons[index] || 0) > 0.5) active.add(id);
  }
  if ((axes[0] || 0) < -0.35) active.add("leftLeft");
  if ((axes[0] || 0) > 0.35) active.add("leftRight");
  if ((axes[1] || 0) < -0.35) active.add("leftUp");
  if ((axes[1] || 0) > 0.35) active.add("leftDown");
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
    else if (validBindings.has(binding) && binding !== "None") keys.add(binding);
  }
  return { keys, mouseButtons };
}
