import assert from "node:assert/strict";
import test from "node:test";
import { API_VERSION, PROTOCOL_MAJOR, apiBuildId, isCompatibleProtocolMajor, protocolMismatchMessage } from "../src/build-info.js";

test("API build identity uses Render commit and hides no compatibility ambiguity", () => {
  assert.equal(API_VERSION, "0.2.0");
  assert.equal(PROTOCOL_MAJOR, 1);
  assert.equal(apiBuildId({ RENDER_GIT_COMMIT: "abc123", P2PLAY_BUILD_ID: "fallback" } as NodeJS.ProcessEnv), "abc123");
  assert.equal(apiBuildId({ P2PLAY_BUILD_ID: "fallback" } as NodeJS.ProcessEnv), "fallback");
  assert.equal(apiBuildId({} as NodeJS.ProcessEnv), "unknown");
  assert.equal(isCompatibleProtocolMajor(undefined), true);
  assert.equal(isCompatibleProtocolMajor(null), true);
  assert.equal(isCompatibleProtocolMajor(1), true);
  assert.equal(isCompatibleProtocolMajor(2), false);
  assert.match(protocolMismatchMessage(2), /protocol 2.*protocol 1.*Update P2PlayrHost/i);
});
