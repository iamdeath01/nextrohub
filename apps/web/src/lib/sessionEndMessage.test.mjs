import test from "node:test";
import assert from "node:assert/strict";
import { sessionEndMessage } from "./sessionEndMessage.ts";

test("session end reasons get accurate player-facing messages", () => {
  assert.equal(sessionEndMessage("time_limit"), "Your reserved play time is complete.");
  assert.equal(sessionEndMessage("host_stop"), "The host stopped hosting this session.");
  assert.equal(sessionEndMessage("host_fault"), "The host could not complete this session.");
  assert.equal(sessionEndMessage("player_end"), "The player ended this session.");
  assert.equal(sessionEndMessage("unknown"), "This session has ended.");
});
