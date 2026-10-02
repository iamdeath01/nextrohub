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

test("terminal session elapsed time freezes at the server end timestamp", () => {
  assert.equal(elapsedSessionSeconds(
    "2026-10-01T10:00:00.000Z",
    Date.parse("2026-10-01T10:15:00.000Z"),
    "2026-10-01T10:04:00.000Z",
  ), 240);
  assert.equal(elapsedSessionSeconds(
    "2026-10-01T10:00:00.000Z",
    Date.parse("2026-10-01T10:03:00.000Z"),
    "2026-10-01T10:05:00.000Z",
  ), 180);
  assert.equal(elapsedSessionSeconds("2026-10-01T10:00:00.000Z", 0, "invalid"), 0);
});
