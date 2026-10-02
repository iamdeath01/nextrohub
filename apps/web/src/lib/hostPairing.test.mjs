import assert from "node:assert/strict";
import test from "node:test";
import { hostPairingUiState, pairingExpiryDescription, parseHostPairingUrl } from "./hostPairing.ts";

const code = "Abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

test("accepts only the one-time P2Playr pairing URI and returns no agent token", () => {
  const result = parseHostPairingUrl(`p2playr://pair?code=${code}`);
  assert.deepEqual(result, { pairingUrl: `p2playr://pair?code=${code}`, code });
  assert.equal(Object.hasOwn(result, "agentToken"), false);
});

test("rejects malformed, duplicate, unrelated, or permanent-token pairing query fields", () => {
  assert.equal(parseHostPairingUrl("not a URI"), null);
  assert.equal(parseHostPairingUrl("p2playr://wrong?code=" + code), null);
  assert.equal(parseHostPairingUrl("p2playr://pair?code=short"), null);
  assert.equal(parseHostPairingUrl(`p2playr://pair?code=${code}&code=${code}`), null);
  assert.equal(parseHostPairingUrl(`p2playr://pair?code=${code}&agentToken=permanent`), null);
  assert.equal(parseHostPairingUrl(`p2playr://pair?code=${code}&machineId=123`), null);
  assert.equal(parseHostPairingUrl(`p2playr://pair?code=${code}#agentToken=permanent`), null);
});

test("expiry message uses the API timestamp and clearly marks expired codes", () => {
  const expiry = new Date("2026-10-02T12:34:00.000Z");
  const expectedTime = expiry.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
  assert.equal(pairingExpiryDescription(expiry.toISOString(), expiry.getTime() - 1),
    `This one-time code expires at ${expectedTime} and can be used once.`);
  assert.equal(pairingExpiryDescription(expiry.toISOString(), expiry.getTime()),
    `This one-time pairing code expired at ${expectedTime}. Create a new code.`);
  assert.equal(pairingExpiryDescription("not-a-date", expiry.getTime()),
    "Pairing expiry could not be confirmed. Create a new code.");
});

test("expired pairing hides the open link and one-time code until a new code is created", () => {
  const expiry = Date.parse("2026-10-02T12:34:00.000Z");
  assert.deepEqual(hostPairingUiState(new Date(expiry).toISOString(), expiry - 1), {
    expired: false, canOpenHost: true,
  });
  assert.deepEqual(hostPairingUiState(new Date(expiry).toISOString(), expiry), {
    expired: true, canOpenHost: false,
  });
  assert.deepEqual(hostPairingUiState("invalid", expiry), {
    expired: true, canOpenHost: false,
  });
});
