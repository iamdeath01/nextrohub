export type ScreenMode = "look" | "cursor";

export type ScreenGesture = {
  id: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  mode: ScreenMode;
  startedAt: number;
  moved: boolean;
  holding: boolean;
};

export function startScreenGesture(id: number, x: number, y: number, mode: ScreenMode, at: number): ScreenGesture {
  return { id, startX: x, startY: y, x, y, mode, startedAt: at, moved: false, holding: false };
}

/** Raw mouse counts use a common picture width so a swipe across the same
 * fraction of the game view behaves consistently after resizing/rotation.
 * Keep the full delta here. The transport splits it into valid Host packets;
 * clipping each sample would make high sensitivity depend on event frequency. */
export function screenGestureMovement(gesture: ScreenGesture, x: number, y: number, gain: number, pictureWidth: number) {
  if (![x, y, gain, pictureWidth].every(Number.isFinite) || gain <= 0 || pictureWidth <= 0) return null;
  const scale = 1280 / pictureWidth;
  const dx = (x - gesture.x) * gain * scale;
  const dy = (y - gesture.y) * gain * scale;
  const moved = gesture.moved || Math.hypot(x - gesture.startX, y - gesture.startY) > 6;
  return { gesture: { ...gesture, x, y, moved }, pointer: gesture.mode === "look" && moved ? { type: "pointer" as const, dx, dy } : null };
}

/** Relative movement is displacement, not a replaceable cursor snapshot.
 * Carry fractional counts and split large movements without changing direction.
 * An explicit age/size limit prevents a disconnected camera replaying old swipes. */
export class RelativeMotionQueue {
  private dx = 0;
  private dy = 0;
  private since = 0;

  add(dx: number, dy: number, at: number) {
    if (![dx, dy, at].every(Number.isFinite)) return;
    if (this.hasPending && at - this.since > 120) this.clear();
    if (!this.hasPending) this.since = at;
    this.dx += dx;
    this.dy += dy;
    const extent = Math.max(Math.abs(this.dx), Math.abs(this.dy));
    if (extent > 64_000) { this.dx *= 64_000 / extent; this.dy *= 64_000 / extent; }
  }

  get hasPending() { return Math.round(this.dx) !== 0 || Math.round(this.dy) !== 0; }

  take(at: number, maxPackets = 8): Array<{ dx: number; dy: number }> {
    if (at - this.since > 120) { this.clear(); return []; }
    const result: Array<{ dx: number; dy: number }> = [];
    for (let index = 0; index < maxPackets && this.hasPending; index++) {
      const scale = Math.min(1, 1000 / Math.max(Math.abs(this.dx), Math.abs(this.dy)));
      const dx = Math.round(this.dx * scale);
      const dy = Math.round(this.dy * scale);
      result.push({ dx, dy });
      this.dx -= dx;
      this.dy -= dy;
    }
    return result;
  }

  clear() { this.dx = 0; this.dy = 0; this.since = 0; }
}

export function shouldTapScreen(gesture: ScreenGesture, at: number) {
  return !gesture.moved && !gesture.holding && (gesture.mode === "cursor" || at - gesture.startedAt < 450);
}

export function boundedRelativePointer(dx: number, dy: number) {
  return {
    dx: Number.isFinite(dx) ? Math.max(-1000, Math.min(1000, dx)) : 0,
    dy: Number.isFinite(dy) ? Math.max(-1000, Math.min(1000, dy)) : 0,
  };
}
