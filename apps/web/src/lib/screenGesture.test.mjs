import assert from "node:assert/strict";
import test from "node:test";
import { boundedRelativePointer, screenGestureMovement, shouldTapScreen, startScreenGesture } from "./screenGesture.ts";

test("swipe look produces relative movement without a cursor position or click", () => {
  const gesture = startScreenGesture(7, 100, 80, "look", 0);
  const result = screenGestureMovement(gesture, 140, 60, 1.8, 1280);
  assert.deepEqual(result.pointer, { type: "pointer", dx: 72, dy: -36 });
  assert.equal(result.gesture.moved, true);
  assert.equal(shouldTapScreen(result.gesture, 100), false);
});

test("equal picture-fraction swipes give equal movement after rotation", () => {
  const wide = screenGestureMovement(startScreenGesture(1, 0, 0, "look", 0), 200, 0, 1.8, 800);
  const portrait = screenGestureMovement(startScreenGesture(1, 0, 0, "look", 0), 100, 0, 1.8, 400);
  assert.equal(wide.pointer.dx, portrait.pointer.dx);
  const next = screenGestureMovement(wide.gesture, 220, 0, 1.8, 800);
  assert.equal(next.pointer.dx, 57.6, "movement uses the last finger position, not its starting point");
});

test("cursor mode retains drag and tap semantics without relative aiming", () => {
  const gesture = startScreenGesture(1, 10, 10, "cursor", 0);
  assert.equal(shouldTapScreen(gesture, 100), true);
  const moved = screenGestureMovement(gesture, 30, 30, 2, 400);
  assert.equal(moved.pointer, null);
  assert.equal(shouldTapScreen(moved.gesture, 100), false);
  assert.equal(shouldTapScreen({ ...gesture, holding: true }, 600), false);
});

test("a stationary long look touch never becomes an accidental shot", () => {
  const gesture = startScreenGesture(3, 100, 100, "look", 500);
  assert.equal(shouldTapScreen(gesture, 600), true);
  assert.equal(shouldTapScreen(gesture, 950), false);
  assert.equal(screenGestureMovement(gesture, 101, 101, 1.8, 700).pointer, null);
});

test("maximum sensitivity and coalesced movement remain accepted by the Host", () => {
  const fast = screenGestureMovement(startScreenGesture(1, 0, 0, "look", 0), 500, -500, 20, 400);
  assert.deepEqual(fast.pointer, { type: "pointer", dx: 1000, dy: -1000 });
  assert.deepEqual(boundedRelativePointer(1400, -2000), { dx: 1000, dy: -1000 });
  assert.deepEqual(boundedRelativePointer(NaN, Infinity), { dx: 0, dy: 0 });
  assert.equal(screenGestureMovement(fast.gesture, 510, 510, 2, 0), null);
});
