import assert from "node:assert/strict";
import test from "node:test";
import { canAdvance, isHostFault, isTerminal, isStaleProgress } from "../src/lifecycle.js";

test("session advances in server-authorized order", () => {
  assert.equal(canAdvance("reserved", "payment_confirmed"), true);
  assert.equal(canAdvance("payment_confirmed", "host_connected"), true);
  assert.equal(canAdvance("host_connected", "active"), false);
  assert.equal(canAdvance("active", "host_connected"), false);
  assert.equal(isStaleProgress("game_launched", "host_connected"), true);
  assert.equal(isTerminal("settled"), true);
});

test("host faults cause full refund and zero host earnings", () => {
  for (const reason of ["host_fault", "host_stop", "host_disconnected", "startup_timeout", "connection_failed"]) {
    assert.equal(isHostFault(reason), true);
  }
  assert.equal(isHostFault("player_end"), false);
  assert.equal(isHostFault("time_limit"), false);
});
