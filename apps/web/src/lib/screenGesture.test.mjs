import assert from "node:assert/strict";
import test from "node:test";
import { boundedRelativePointer, RelativeMotionQueue, screenGestureMovement, shouldTapScreen, startScreenGesture } from "./screenGesture.ts";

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

test("maximum sensitivity preserves displacement across valid Host packets", () => {
  const fast = screenGestureMovement(startScreenGesture(1, 0, 0, "look", 0), 20, -20, 200, 640);
  assert.deepEqual(fast.pointer, { type: "pointer", dx: 8000, dy: -8000 });
  const queue = new RelativeMotionQueue();
  queue.add(fast.pointer.dx, fast.pointer.dy, 0);
  const packets = queue.take(16);
  assert.equal(packets.length, 8);
  assert.ok(packets.every(delta => Math.abs(delta.dx) <= 1000 && Math.abs(delta.dy) <= 1000));
  assert.equal(packets.reduce((sum, delta) => sum + delta.dx, 0), 8000);
  assert.equal(packets.reduce((sum, delta) => sum + delta.dy, 0), -8000);
  assert.equal(queue.hasPending, false);
  assert.deepEqual(boundedRelativePointer(1400, -2000), { dx: 1000, dy: -1000 });
  assert.deepEqual(boundedRelativePointer(NaN, Infinity), { dx: 0, dy: 0 });
  assert.equal(screenGestureMovement(fast.gesture, 510, 510, 2, 0), null);
});

test("swipe, lift, reposition and swipe again never reverse the camera or send coordinates", () => {
  const first = screenGestureMovement(startScreenGesture(1, 100, 80, "look", 0), 400, 80, 2, 1280);
  const second = screenGestureMovement(startScreenGesture(2, 100, 80, "look", 300), 400, 80, 2, 1280);
  assert.equal(first.pointer.dx, 600);
  assert.equal(second.pointer.dx, 600);
  assert.equal("x" in second.pointer, false);
  assert.equal("y" in second.pointer, false);
  const queue = new RelativeMotionQueue();
  queue.add(first.pointer.dx, first.pointer.dy, 1);
  queue.add(second.pointer.dx, second.pointer.dy, 5);
  assert.deepEqual(queue.take(16), [{ dx: 1000, dy: 0 }, { dx: 200, dy: 0 }]);
});

test("relative movement carries subpixel counts and bounds delayed input", () => {
  const queue = new RelativeMotionQueue();
  queue.add(0.2, -0.2, 0); queue.add(0.2, -0.2, 1);
  assert.deepEqual(queue.take(16), []);
  queue.add(0.2, -0.2, 20);
  assert.deepEqual(queue.take(32), [{ dx: 1, dy: -1 }]);
  queue.add(6000, 3000, 33);
  assert.deepEqual(queue.take(50, 2), [{ dx: 1000, dy: 500 }, { dx: 1000, dy: 500 }]);
  assert.deepEqual(queue.take(160), [], "old motion cannot rotate the camera after congestion clears");
  queue.add(2000, 0, 170); queue.clear();
  assert.deepEqual(queue.take(175), [], "blur/disconnect/mode change clears pending movement");
  queue.add(NaN, Infinity, 180);
  assert.equal(queue.hasPending, false);
});
