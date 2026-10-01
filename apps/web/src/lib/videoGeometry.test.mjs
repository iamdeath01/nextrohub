import assert from "node:assert/strict";
import test from "node:test";
import { pointToVideo, videoGeometry } from "./videoGeometry.ts";

test("contain preserves a 16:9 frame in a wide landscape viewport and ignores side bars", () => {
  const geometry = videoGeometry({ left: 0, top: 0, width: 1280, height: 589 }, 1920, 1080, "contain");
  assert.ok(Math.abs(geometry.controls.width - 1047.111) < 1);
  assert.equal(geometry.controls.height, 589);
  assert.equal(pointToVideo(20, 294, geometry, "contain"), null);
  const center = pointToVideo(640, 294.5, geometry, "contain");
  assert.ok(center && Math.abs(center.x - 0.5) < 0.002 && Math.abs(center.y - 0.5) < 0.002);
});

test("cover fills the viewport and maps cropped edges to the correct source region", () => {
  const geometry = videoGeometry({ left: 10, top: 20, width: 390, height: 844 }, 1920, 1080, "cover");
  assert.deepEqual(geometry.controls, { left: 10, top: 20, width: 390, height: 844 });
  const left = pointToVideo(10, 442, geometry, "cover");
  assert.ok(left && left.x > 0.35 && left.x < 0.4);
  assert.equal(pointToVideo(0, 442, geometry, "cover"), null);
});

test("portrait and zero-size viewports remain finite", () => {
  const portrait = videoGeometry({ left: 0, top: 0, width: 390, height: 844 }, 1280, 720, "contain");
  assert.equal(portrait.controls.width, 390);
  assert.ok(portrait.controls.height === 219.375);
  const empty = videoGeometry({ left: 0, top: 0, width: 0, height: 0 }, 0, 0, "contain");
  assert.deepEqual(pointToVideo(0, 0, empty, "contain"), null);
});
