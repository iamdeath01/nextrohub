import assert from "node:assert/strict";
import test from "node:test";
import { streamQualityFeedback, readStreamQualityPreference } from "./streamQuality.ts";

test("feedback preserves measured zeros but does not invent missing network statistics", () => {
  assert.deepEqual(streamQualityFeedback({ bitrateMbps: 4.8, packetLoss: 0 }, "auto", 2000), {
    type: "quality_feedback", preference: "auto", sampleMs: 2000, packetLossPct: 0, receivedMbps: 4.8,
  });
  assert.equal(streamQualityFeedback({ rttMs: 5 }, "auto", 2000), null);
  assert.equal(streamQualityFeedback({ bitrateMbps: NaN }, "auto", 2000), null);
  assert.equal(streamQualityFeedback({ bitrateMbps: 5 }, "auto", 40000), null);
});

test("quality selection falls back safely on unavailable or invalid local storage", () => {
  assert.equal(readStreamQualityPreference({ getItem() { throw new Error("denied"); } }), "auto");
  assert.equal(readStreamQualityPreference({ getItem() { return "clear"; } }), "clear");
  assert.equal(readStreamQualityPreference({ getItem() { return "injected"; } }), "auto");
});

test("fractional RTCStats intervals are sent as whole milliseconds for host compatibility", () => {
  const feedback = streamQualityFeedback({ bitrateMbps: 4.8, packetLoss: 0 }, "clear", 1999.750244140625);
  assert.equal(feedback.sampleMs, 2000);
  assert.equal(Number.isInteger(feedback.sampleMs), true);
  assert.equal(streamQualityFeedback({ bitrateMbps: 5 }, "clear", 499.99), null);
});
