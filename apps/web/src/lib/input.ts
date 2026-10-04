export type InputMessage =
  | { type: "camera"; epoch: number; total_x: number; total_y: number; sequence?: number }
  | { type: "key"; code: string; down: boolean }
  | { type: "mouse"; dx: number; dy: number; buttons?: number; x?: number; y?: number; sequence?: number }
  | { type: "pointer"; dx: number; dy: number; x?: number; y?: number; sequence?: number }
  | { type: "gamepad"; axes: number[]; buttons: number[]; sequence?: number }
  | { type: "release_all"; sequence?: number }
  | { type: "stop" };

/**
 * Merge independently controlled input sources into the single state expected
 * by the Windows host. A touch tap releasing MouseLeft must not clear a held
 * MouseLeft owned by the virtual gamepad, and keyboard/gamepad snapshots must
 * not release keys or buttons owned by another source.
 */
export class InputArbiter {
  get mouseButtons() { return [...this.mouseBySource.values()].reduce((mask, value) => mask | value, 0); }
  private keys = new Map<string, Set<string>>();
  private keysBySource = new Map<string, Set<string>>();
  private mouseBySource = new Map<string, number>();
  private gamepads = new Map<string, { axes: number[]; buttons: number[] }>();

  apply(source: string, message: InputMessage): InputMessage[] {
    if (message.type === "key") {
      let sources = this.keys.get(message.code);
      const wasDown = Boolean(sources?.size);
      if (message.down) {
        if (!sources) this.keys.set(message.code, sources = new Set());
        sources.add(source);
        let keys = this.keysBySource.get(source);
        if (!keys) this.keysBySource.set(source, keys = new Set());
        keys.add(message.code);
      } else {
        sources?.delete(source);
        this.keysBySource.get(source)?.delete(message.code);
        if (!this.keysBySource.get(source)?.size) this.keysBySource.delete(source);
        if (!sources?.size) this.keys.delete(message.code);
      }
      const isDown = Boolean(this.keys.get(message.code)?.size);
      return wasDown === isDown ? [] : [{ ...message, down: isDown }];
    }

    if (message.type === "mouse") {
      if (message.buttons !== undefined) this.mouseBySource.set(source, message.buttons & 7);
      const buttons = [...this.mouseBySource.values()].reduce((mask, value) => mask | value, 0);
      return [{ ...message, ...(message.buttons !== undefined || this.mouseBySource.size ? { buttons } : {}) }];
    }

    if (message.type === "gamepad") {
      this.gamepads.set(source, { axes: [...message.axes], buttons: [...message.buttons] });
      return [this.mergedGamepad(message.sequence)];
    }

    return [message];
  }

  releaseSource(source: string): InputMessage[] {
    const output: InputMessage[] = [];
    for (const code of this.keysBySource.get(source) ?? []) {
      const owners = this.keys.get(code);
      owners?.delete(source);
      if (!owners?.size) {
        this.keys.delete(code);
        output.push({ type: "key", code, down: false });
      }
    }
    this.keysBySource.delete(source);

    const priorMouse = this.mouseBySource.get(source);
    this.mouseBySource.delete(source);
    const mouse = [...this.mouseBySource.values()].reduce((mask, value) => mask | value, 0);
    if (priorMouse && priorMouse !== mouse) output.push({ type: "mouse", dx: 0, dy: 0, buttons: mouse });

    const priorPad = this.gamepads.get(source);
    this.gamepads.delete(source);
    if (priorPad) output.push(this.mergedGamepad());
    return output;
  }

  releaseAll(): InputMessage[] {
    const output: InputMessage[] = [];
    for (const code of this.keys.keys()) output.push({ type: "key", code, down: false });
    if ([...this.mouseBySource.values()].some(mask => mask !== 0)) {
      output.push({ type: "mouse", dx: 0, dy: 0, buttons: 0 });
    }
    if ([...this.gamepads.values()].some(pad =>
      pad.axes.some(value => Math.abs(value) > 0.001) || pad.buttons.some(value => value > 0.001))) {
      output.push(gamepadMessage([], []));
    }
    this.keys.clear();
    this.keysBySource.clear();
    this.mouseBySource.clear();
    this.gamepads.clear();
    return output;
  }

  private mergedGamepad(sequence?: number): Extract<InputMessage, { type: "gamepad" }> {
    const pads = [...this.gamepads.values()];
    const axes = Array.from({ length: 4 }, (_, index) =>
      pads.map(pad => pad.axes[index] || 0).reduce((selected, value) =>
        Math.abs(value) > Math.abs(selected) ? value : selected, 0));
    const buttons = Array.from({ length: 17 }, (_, index) =>
      pads.reduce((pressed, pad) => Math.max(pressed, pad.buttons[index] || 0), 0));
    return { ...gamepadMessage(axes, buttons), ...(sequence === undefined ? {} : { sequence }) };
  }
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function gamepadMessage(axes: readonly number[], buttons: readonly number[]): Extract<InputMessage, { type: "gamepad" }> {
  return {
    type: "gamepad",
    axes: Array.from({ length: 4 }, (_, index) => {
      const axis = axes[index] || 0;
      return Math.abs(axis) < 0.08 ? 0 : Math.round(clamp(axis, -1, 1) * 1000) / 1000;
    }),
    buttons: Array.from({ length: 17 }, (_, index) => Math.round(clamp(buttons[index] || 0, 0, 1) * 1000) / 1000),
  };
}

export function connectionLabel(rttMs?: number, packetLossPercent?: number) {
  if (rttMs === undefined) return "Connecting";
  if (rttMs < 45 && (packetLossPercent ?? 0) < 2) return "Excellent";
  if (rttMs < 95 && (packetLossPercent ?? 0) < 5) return "Good";
  return "Unstable";
}

export function formatDuration(seconds: number) {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
