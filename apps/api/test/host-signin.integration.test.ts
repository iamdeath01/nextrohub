import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;
integration("host browser sign-in keeps credentials on the app, is single-use and owner-bound", async () => {
  await assertIntegrationDatabaseIsolated();
  const app = await buildServer(configFromEnv({ ...process.env, NODE_ENV: "test", FREE_PLAY_ENABLED: "false" }));
  const suffix = randomUUID().slice(0,8);
  try {
    const register = async (name: string) => {
      const r = await app.inject({ method: "POST", url: "/auth/register", payload: { name, email: `${name}-${suffix}@example.test`, password: "test-signin-password-long" } });
      assert.equal(r.statusCode, 201, r.body);
      return { cookie: r.headers["set-cookie"] as string, id: r.json().user.id };
    };
    const owner = await register("device-owner"), other = await register("device-other");
    const start = await app.inject({ method: "POST", url: "/host/signin/start", payload: { name: "My gaming PC" } });
    assert.equal(start.statusCode, 200, start.body);
    const { browserUrl, pollToken } = start.json();
    const requestToken = new URL(browserUrl).searchParams.get("request");
    assert.ok(requestToken && requestToken !== pollToken);
    const details = await app.inject({ method: "POST", url: "/host/signin/details", payload: { request: requestToken } });
    assert.deepEqual(Object.keys(details.json()).sort(), ["approved", "expiresAt", "pcName"]);
    const pending = await app.inject({ method: "POST", url: "/host/signin/poll", payload: { pollToken } });
    assert.equal(pending.statusCode, 202);
    const unauth = await app.inject({ method: "POST", url: "/host/signin/approve", payload: { request: requestToken } });
    assert.equal(unauth.statusCode, 401);
    const approved = await app.inject({ method: "POST", url: "/host/signin/approve", headers: { cookie: owner.cookie }, payload: { request: requestToken } });
    assert.equal(approved.statusCode, 200, approved.body);
    const different = await app.inject({ method: "POST", url: "/host/signin/approve", headers: { cookie: other.cookie }, payload: { request: requestToken } });
    assert.equal(different.statusCode, 409);
    const leakedTokenAttempt = await app.inject({ method: "POST", url: "/host/signin/poll", payload: { pollToken: requestToken } });
    assert.equal(leakedTokenAttempt.statusCode, 410);
    const linked = await app.inject({ method: "POST", url: "/host/signin/poll", payload: { pollToken } });
    assert.equal(linked.statusCode, 200, linked.body);
    const identity = linked.json();
    assert.equal(identity.account.id, owner.id);
    const machine = await pool.query("SELECT owner_id,agent_token_hash FROM machines WHERE id=$1", [identity.machineId]);
    assert.equal(machine.rows[0].owner_id, owner.id);
    assert.notEqual(machine.rows[0].agent_token_hash, identity.agentToken);
    const replay = await app.inject({ method: "POST", url: "/host/signin/poll", payload: { pollToken } });
    assert.equal(replay.statusCode, 410);
    const retryStart = await app.inject({ method: "POST", url: "/host/signin/start", headers: { authorization: `Bearer ${identity.agentToken}` }, payload: { name: "My gaming PC", machineId: identity.machineId } });
    const retryRequest = new URL(retryStart.json().browserUrl).searchParams.get("request");
    const stolen = await app.inject({ method: "POST", url: "/host/signin/approve", headers: { cookie: other.cookie }, payload: { request: retryRequest } });
    assert.equal(stolen.statusCode, 403);
    const expired = await app.inject({ method: "POST", url: "/host/signin/start", payload: { name: "Expired PC" } });
    await pool.query("UPDATE host_device_signins SET expires_at=now()-interval '1 second' WHERE pc_name='Expired PC'");
    const denied = await app.inject({ method: "POST", url: "/host/signin/poll", payload: { pollToken: expired.json().pollToken } });
    assert.equal(denied.statusCode, 410);
  } finally { await app.close(); }
});
