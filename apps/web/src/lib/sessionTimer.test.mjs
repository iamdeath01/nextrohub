import assert from "node:assert/strict";
import test from "node:test";
import { elapsedSessionSeconds } from "./sessionTimer.ts";

test("elapsed timer stays pending until server playback start is acknowledged", () => {
  assert.equal(elapsedSessionSeconds(null, 151_999), null);
});

test("server acknowledged start becomes the authoritative elapsed time", () => {
  assert.equal(elapsedSessionSeconds("2026-10-01T10:00:00.000Z", Date.parse("2026-10-01T10:02:31.000Z")), 151);
  assert.equal(elapsedSessionSeconds("invalid", 10_000), null);
});
