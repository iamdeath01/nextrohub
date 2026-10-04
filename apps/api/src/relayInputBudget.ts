/** Motion is split to match the existing Host's 1000-count packet limit.
 * Give it a separate bounded budget so it cannot consume the allowance for
 * ordered key/button transitions or create an unbounded relay flood. */
export class RelayInputBudget {
  private windowStart = 0;
  private motion = 0;
  private state = 0;
  private transitions = 0;

  accept(payload: Record<string, unknown>, at: number): "allow" | "drop" | "close" {
    if (at - this.windowStart > 1000 || at < this.windowStart) {
      this.windowStart = at; this.motion = 0; this.state = 0; this.transitions = 0;
    }
    if (payload.type === "mouse" && payload.x === undefined && payload.y === undefined
      && typeof payload.dx === "number" && typeof payload.dy === "number"
      && Number.isFinite(payload.dx) && Number.isFinite(payload.dy)
      && Math.abs(payload.dx) <= 1000 && Math.abs(payload.dy) <= 1000 && (payload.dx !== 0 || payload.dy !== 0)) {
      return ++this.motion > 600 ? "close" : "allow";
    }
    if (payload.type === "pointer" || payload.type === "gamepad" || payload.type === "camera") return ++this.state > 90 ? "drop" : "allow";
    return ++this.transitions > 120 ? "close" : "allow";
  }
}
