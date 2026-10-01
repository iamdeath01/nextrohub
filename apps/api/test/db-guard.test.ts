import assert from "node:assert/strict";
import test from "node:test";
import { assertIntegrationDatabaseIsolated, isSafeIntegrationDatabaseUrl } from "../src/db.js";

test("integration database URL must be a named local disposable database", () => {
  assert.equal(isSafeIntegrationDatabaseUrl("postgresql://tester:secret@127.0.0.1:55432/p2play_test_ci"), true);
  assert.equal(isSafeIntegrationDatabaseUrl("postgresql://tester:secret@localhost/p2play_test_ci"), true);
  assert.equal(isSafeIntegrationDatabaseUrl("postgresql://tester:secret@[::1]:55432/p2play_test_ipv6"), true);
  assert.equal(isSafeIntegrationDatabaseUrl("postgresql://tester:secret@remote.example.test/p2play_test_ci"), false);
  assert.equal(isSafeIntegrationDatabaseUrl("postgresql://tester:secret@127.0.0.1/p2play"), false);
  assert.equal(isSafeIntegrationDatabaseUrl("postgresql://tester:secret@127.0.0.1/public"), false);
});

test("integration guard refuses to run without explicit opt-in before connecting", async () => {
  const oldRun = process.env.P2PLAY_INTEGRATION_DB;
  const oldUrl = process.env.DATABASE_URL;
  delete process.env.P2PLAY_INTEGRATION_DB;
  delete process.env.DATABASE_URL;
  try {
    await assert.rejects(assertIntegrationDatabaseIsolated(), /explicitly named localhost p2play_test_\* database/);
  } finally {
    if (oldRun === undefined) delete process.env.P2PLAY_INTEGRATION_DB;
    else process.env.P2PLAY_INTEGRATION_DB = oldRun;
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
  }
});
