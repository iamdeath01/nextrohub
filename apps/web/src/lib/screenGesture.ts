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
 * Each output stays inside the Host's existing +/-1000 input limit. */
export function screenGestureMovement(gesture: ScreenGesture, x: number, y: number, gain: number, pictureWidth: number) {
  if (![x, y, gain, pictureWidth].every(Number.isFinite) || gain <= 0 || pictureWidth <= 0) return null;
  const scale = 1280 / pictureWidth;
  const dx = Math.max(-1000, Math.min(1000, (x - gesture.x) * gain * scale));
  const dy = Math.max(-1000, Math.min(1000, (y - gesture.y) * gain * scale));
  const moved = gesture.moved || Math.hypot(x - gesture.startX, y - gesture.startY) > 6;
  return { gesture: { ...gesture, x, y, moved }, pointer: gesture.mode === "look" && moved ? { type: "pointer" as const, dx, dy } : null };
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
