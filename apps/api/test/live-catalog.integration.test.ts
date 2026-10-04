import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("public catalog follows live availability for custom community games", async () => {
  await assertIntegrationDatabaseIsolated();
  const app = await buildServer(configFromEnv({
    ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", FREE_PLAY_ENABLED: "false"
  }));
  const suffix = randomUUID().slice(0, 8);
  let ownerId = "", machineId = "", gameId = "", sessionId = "";
  try {
    const registered = await app.inject({ method: "POST", url: "/auth/register", payload: {
      name: `catalog-owner-${suffix}`, email: `catalog-owner-${suffix}@example.test`, password: "strong-test-password"
    } });
    assert.equal(registered.statusCode, 201, registered.body);
    const owner = registered.json();
    ownerId = owner.user.id;
    const cookie = registered.headers["set-cookie"] as string;

    const machine = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie }, payload: {
      name: "Community Catalog PC", gpu: "NVIDIA RTX 4060"
    } });
    assert.equal(machine.statusCode, 201, machine.body);
    machineId = machine.json().machine.id;
    const agentHeaders = { authorization: `Bearer ${machine.json().agentToken as string}` };
    const enabled = await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`,
      headers: { cookie }, payload: { hostingEnabled: true } });
    assert.equal(enabled.statusCode, 200, enabled.body);

    const title = `Community game ${suffix}`;
    const created = await app.inject({ method: "POST", url: "/me/games", headers: { cookie }, payload: {
      title, offlinePlayable: true
    } });
    assert.equal(created.statusCode, 201, created.body);
    gameId = created.json().game.id;
    const installed = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
      headers: agentHeaders, payload: { gameId, type: "executable", enabled: true } });
    assert.equal(installed.statusCode, 201, installed.body);
    const installationId = installed.json().installation.id as string;
    const heartbeat = () => app.inject({ method: "POST", url: `/host/machines/${machineId}/heartbeat`,
      headers: agentHeaders, payload: {} });
    assert.equal((await heartbeat()).statusCode, 200);

    const catalogHasGame = async () => (await app.inject({ method: "GET", url: "/games" })).json().games
      .some((game: { id: string }) => game.id === gameId);
    const ownerGame = async () => {
      const response = await app.inject({ method: "GET", url: "/me/games", headers: { cookie } });
      return response.json().games.find((game: { id: string }) => game.id === gameId);
    };

    assert.equal(await catalogHasGame(), false, "an unpublished custom game stays out of the public catalog");
    assert.equal((await ownerGame()).availableHosts, 1, "the owner can manage an unpublished game with a ready host");

    const publish = await app.inject({ method: "PATCH", url: `/me/games/${gameId}`,
      headers: { cookie }, payload: { communityPublished: true } });
    assert.equal(publish.statusCode, 200, publish.body);
    const catalog = await app.inject({ method: "GET", url: "/games" });
    const listing = catalog.json().games.find((game: { id: string }) => game.id === gameId);
    assert.equal(listing?.title, title, "custom titles are discovered from live community data");
    assert.equal(listing?.availableHosts, 1);

    await pool.query("UPDATE machines SET last_seen=now()-interval '1 minute' WHERE id=$1", [machineId]);
    assert.equal(await catalogHasGame(), false, "a host with a stale heartbeat is not bookable");
    assert.equal((await ownerGame()).availableHosts, 0, "offline games remain visible in the owner's management area");
    assert.equal((await heartbeat()).statusCode, 200);
    assert.equal(await catalogHasGame(), true, "the game returns after its host heartbeat resumes");

    const stopped = await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`,
      headers: { cookie }, payload: { hostingEnabled: false } });
    assert.equal(stopped.statusCode, 200, stopped.body);
    assert.equal(await catalogHasGame(), false, "a stopped host is removed from the public catalog");
    assert.ok(await ownerGame(), "the owner can still manage a game while its host is stopped");

    const resumed = await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`,
      headers: { cookie }, payload: { hostingEnabled: true } });
    assert.equal(resumed.statusCode, 200, resumed.body);
    assert.equal((await heartbeat()).statusCode, 200);
    assert.equal(await catalogHasGame(), true, "the game returns when the host is ready again");

    const reservation = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie }, payload: {
      installationId, minutes: 15
    } });
    assert.equal(reservation.statusCode, 201, reservation.body);
    sessionId = reservation.json().session.id;
    assert.equal(await catalogHasGame(), false, "a host at capacity is not advertised as available");
    assert.equal((await ownerGame()).availableHosts, 0);

    await pool.query("UPDATE sessions SET status='settled' WHERE id=$1", [sessionId]);
    assert.equal(await catalogHasGame(), true, "the game returns when its host has capacity again");
  } finally {
    if (sessionId) {
      await pool.query("DELETE FROM payment_orders WHERE session_id=$1", [sessionId]);
      await pool.query("DELETE FROM sessions WHERE id=$1", [sessionId]);
    }
    if (machineId) {
      await pool.query("DELETE FROM installations WHERE machine_id=$1", [machineId]);
      await pool.query("DELETE FROM machines WHERE id=$1", [machineId]);
    }
    if (gameId) await pool.query("DELETE FROM games WHERE id=$1", [gameId]);
    if (ownerId) await pool.query("DELETE FROM auth_sessions WHERE user_id=$1", [ownerId]);
    await app.close();
  }
});
