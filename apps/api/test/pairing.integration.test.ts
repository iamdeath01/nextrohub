import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";
import { tokenHash } from "../src/security.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("pairing codes are owner-issued, short-lived, single-use, and blocked during a live reservation", async () => {
  await assertIntegrationDatabaseIsolated();
  const app = await buildServer(configFromEnv({ ...process.env, NODE_ENV: "test", FREE_PLAY_ENABLED: "false", ADMIN_TOKEN: "pair-test-admin" }));
  const suffix = randomUUID().slice(0, 8);
  const gameId = randomUUID();
  let ownerId = "", otherId = "", machineId = "", sessionId = "";
  try {
    const signup = async (name: string) => {
      const response = await app.inject({ method: "POST", url: "/auth/register", payload: {
        name, email: `${name}-${suffix}@example.test`, password: "pair-test-password-long"
      } });
      assert.equal(response.statusCode, 201, response.body);
      return { id: response.json().user.id as string, cookie: response.headers["set-cookie"] as string };
    };
    const owner = await signup("pair-owner"); ownerId = owner.id;
    const other = await signup("pair-other"); otherId = other.id;
    const machine = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie: owner.cookie },
      payload: { name: "Pair test PC" } });
    assert.equal(machine.statusCode, 201, machine.body);
    machineId = machine.json().machine.id;
    const originalToken = machine.json().agentToken as string;
    const otherMachineAttempt = await app.inject({ method: "POST", url: `/host/machines/${machineId}/pairing-code`,
      headers: { cookie: other.cookie } });
    assert.equal(otherMachineAttempt.statusCode, 404);

    const first = await app.inject({ method: "POST", url: `/host/machines/${machineId}/pairing-code`, headers: { cookie: owner.cookie } });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.headers["cache-control"], "no-store");
    const firstUrl = new URL(first.json().pairingUrl);
    assert.equal(firstUrl.protocol, "p2playr:");
    assert.equal(firstUrl.hostname, "pair");
    const firstCode = firstUrl.searchParams.get("code")!;
    assert.match(firstCode, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(Date.parse(first.json().expiresAt) - Date.now() > 4 * 60_000);
    const firstRecord = await pool.query("SELECT code_hash FROM host_pairing_codes WHERE machine_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL", [machineId]);
    assert.equal(firstRecord.rowCount, 1);
    assert.equal(firstRecord.rows[0].code_hash, tokenHash(firstCode));
    assert.notEqual(firstRecord.rows[0].code_hash, firstCode);

    const second = await app.inject({ method: "POST", url: `/host/machines/${machineId}/pairing-code`, headers: { cookie: owner.cookie } });
    assert.equal(second.statusCode, 200, second.body);
    const secondCode = new URL(second.json().pairingUrl).searchParams.get("code")!;
    assert.equal((await pool.query("SELECT revoked_at IS NOT NULL AS revoked FROM host_pairing_codes WHERE code_hash=$1", [tokenHash(firstCode)])).rows[0].revoked, true);
    const oldExchange = await app.inject({ method: "POST", url: "/host/pairing-codes/exchange", payload: { code: firstCode } });
    assert.equal(oldExchange.statusCode, 409);

    await pool.query(`INSERT INTO games(id,title,rights_status,rights_evidence_url,cleared_at,gameplay_mode)
      VALUES($1,$2,'cleared','pairing-integration-test',now(),'offline')`, [gameId, `Pairing test ${suffix}`]);
    const agentHeaders = { authorization: `Bearer ${originalToken}` };
    const install = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`, headers: agentHeaders,
      payload: { gameId, type: "executable", enabled: true } });
    assert.equal(install.statusCode, 201, install.body);
    await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`, headers: agentHeaders, payload: { hostingEnabled: true } });
    await app.inject({ method: "POST", url: `/host/machines/${machineId}/heartbeat`, headers: agentHeaders, payload: {} });
    const reservation = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: other.cookie },
      payload: { installationId: install.json().installation.id, minutes: 15 } });
    assert.equal(reservation.statusCode, 201, reservation.body);
    sessionId = reservation.json().session.id;
    const blockedExchange = await app.inject({ method: "POST", url: "/host/pairing-codes/exchange", payload: { code: secondCode } });
    assert.equal(blockedExchange.statusCode, 409);
    assert.match(blockedExchange.json().error, /active game session/);
    const stillPending = await pool.query("SELECT consumed_at IS NULL AS pending FROM host_pairing_codes WHERE code_hash=$1", [tokenHash(secondCode)]);
    assert.equal(stillPending.rows[0].pending, true, "a blocked takeover does not consume its one-time code");
    await app.inject({ method: "POST", url: `/sessions/${sessionId}/end`, headers: { cookie: other.cookie }, payload: {} });

    const exchanged = await app.inject({ method: "POST", url: "/host/pairing-codes/exchange", payload: { code: secondCode } });
    assert.equal(exchanged.statusCode, 200, exchanged.body);
    assert.equal(exchanged.headers["cache-control"], "no-store");
    assert.equal(exchanged.json().machineId, machineId);
    assert.equal(exchanged.json().apiUrl, "https://p2playr.com");
    assert.match(exchanged.json().agentToken, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(exchanged.json().agentToken, originalToken);
    const replay = await app.inject({ method: "POST", url: "/host/pairing-codes/exchange", payload: { code: secondCode } });
    assert.equal(replay.statusCode, 409);
    const oldAgent = await app.inject({ method: "GET", url: `/host/machines/${machineId}/agent-status`, headers: agentHeaders });
    assert.equal(oldAgent.statusCode, 401);
    const newAgent = await app.inject({ method: "GET", url: `/host/machines/${machineId}/agent-status`,
      headers: { authorization: `Bearer ${exchanged.json().agentToken}` } });
    assert.equal(newAgent.statusCode, 200);
    const storedToken = await pool.query("SELECT agent_token_hash FROM machines WHERE id=$1", [machineId]);
    assert.equal(storedToken.rows[0].agent_token_hash, tokenHash(exchanged.json().agentToken));

    const third = await app.inject({ method: "POST", url: `/host/machines/${machineId}/pairing-code`, headers: { cookie: owner.cookie } });
    assert.equal(third.statusCode, 200);
    const thirdCode = new URL(third.json().pairingUrl).searchParams.get("code")!;
    const arbitraryCallback = await app.inject({ method: "POST", url: "/host/pairing-codes/exchange",
      payload: { code: thirdCode, callbackUrl: "https://attacker.example/collect" } });
    assert.equal(arbitraryCallback.statusCode, 400);
    await pool.query("UPDATE host_pairing_codes SET expires_at=now()-interval '1 second' WHERE code_hash=$1", [tokenHash(thirdCode)]);
    const expired = await app.inject({ method: "POST", url: "/host/pairing-codes/exchange", payload: { code: thirdCode } });
    assert.equal(expired.statusCode, 409);
  } finally {
    if (sessionId) {
      await pool.query("DELETE FROM payment_orders WHERE session_id=$1", [sessionId]);
      await pool.query("DELETE FROM sessions WHERE id=$1", [sessionId]);
    }
    if (machineId) {
      await pool.query("DELETE FROM host_pairing_codes WHERE machine_id=$1", [machineId]);
      await pool.query("DELETE FROM installations WHERE machine_id=$1", [machineId]);
      await pool.query("DELETE FROM machines WHERE id=$1", [machineId]);
    }
    if (gameId) await pool.query("DELETE FROM games WHERE id=$1", [gameId]);
    const userIds = [ownerId, otherId].filter(Boolean);
    if (userIds.length) {
      await pool.query("DELETE FROM auth_sessions WHERE user_id=ANY($1::uuid[])", [userIds]);
      await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [userIds]);
    }
    await app.close();
  }
});
