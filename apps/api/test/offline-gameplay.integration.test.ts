import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("offline policy governs personal import, library classification, and direct-ID reservation", async () => {
  await assertIntegrationDatabaseIsolated();
  const app = await buildServer(configFromEnv({ ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", FREE_PLAY_ENABLED: "false" }));
  const suffix = randomUUID().slice(0, 8);
  let ownerId = "", machineId = "";
  const gameIds: string[] = [];
  try {
    const register = await app.inject({ method: "POST", url: "/auth/register", payload: {
      name: "offline-policy-owner", email: `offline-policy-${suffix}@example.test`, password: "strong-test-password"
    } });
    assert.equal(register.statusCode, 201, register.body);
    ownerId = register.json().user.id;
    const cookie = register.headers["set-cookie"] as string;
    const createdMachine = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie }, payload: {
      name: "Offline policy PC", gpu: "NVIDIA RTX 4060"
    } });
    assert.equal(createdMachine.statusCode, 201, createdMachine.body);
    machineId = createdMachine.json().machine.id;
    const agent = { authorization: `Bearer ${createdMachine.json().agentToken as string}` };
    const enabledHost = await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`, headers: { cookie },
      payload: { personalOnly: true, hostingEnabled: true } });
    assert.equal(enabledHost.statusCode, 200, enabledHost.body);
    await app.inject({ method: "POST", url: `/host/machines/${machineId}/heartbeat`, headers: agent, payload: {} });

    const legacyKnownOffline = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`, headers: agent,
      payload: { title: "A Plague Tale: Requiem", type: "steam" } });
    assert.equal(legacyKnownOffline.statusCode, 201, legacyKnownOffline.body);
    assert.equal(legacyKnownOffline.json().gameplayMode, "offline");
    gameIds.push(legacyKnownOffline.json().gameId);

    const unconfirmedHostImport = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`, headers: agent,
      payload: { title: `Imported Game ${suffix}`, type: "executable" } });
    assert.equal(unconfirmedHostImport.statusCode, 400);
    assert.match(unconfirmedHostImport.json().error, /Confirm that this game supports offline play/);
    const confirmedHostImport = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`, headers: agent,
      payload: { title: `Imported Game ${suffix}`, type: "executable", offlinePlayable: true } });
    assert.equal(confirmedHostImport.statusCode, 201, confirmedHostImport.body);
    assert.equal(confirmedHostImport.json().gameplayMode, "offline");
    gameIds.push(confirmedHostImport.json().gameId);

    const unknown = await app.inject({ method: "POST", url: "/me/games", headers: { cookie }, payload: {
      title: `Unclassified Game ${suffix}`
    } });
    assert.equal(unknown.statusCode, 201, unknown.body);
    const unknownId = unknown.json().game.id as string;
    gameIds.push(unknownId);
    assert.equal(unknown.json().game.gameplayMode, "unknown");
    const defaultLibrary = await app.inject({ method: "GET", url: "/me/games", headers: { cookie } });
    assert.ok(!defaultLibrary.json().games.some((game: { id: string }) => game.id === unknownId));
    const pendingLibrary = await app.inject({ method: "GET", url: "/me/games?includePending=1", headers: { cookie } });
    assert.ok(pendingLibrary.json().games.some((game: { id: string; gameplayMode: string }) =>
      game.id === unknownId && game.gameplayMode === "unknown"));
    const confirmed = await app.inject({ method: "PATCH", url: `/me/games/${unknownId}`, headers: { cookie },
      payload: { offlinePlayable: true } });
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    assert.equal(confirmed.json().game.gameplayMode, "offline");
    assert.ok((await app.inject({ method: "GET", url: "/me/games", headers: { cookie } })).json().games
      .some((game: { id: string }) => game.id === unknownId));

    const explicitlyConfirmed = await app.inject({ method: "POST", url: "/me/games", headers: { cookie }, payload: {
      title: `Explicitly Approved ${suffix}`, offlinePlayable: true
    } });
    assert.equal(explicitlyConfirmed.statusCode, 201, explicitlyConfirmed.body);
    assert.equal(explicitlyConfirmed.json().game.gameplayMode, "offline");
    gameIds.push(explicitlyConfirmed.json().game.id);

    const rejectedOnlineOverride = await app.inject({ method: "POST", url: "/me/games", headers: { cookie }, payload: {
      title: "Warframe", offlinePlayable: true
    } });
    assert.equal(rejectedOnlineOverride.statusCode, 409);
    const online = await app.inject({ method: "POST", url: "/me/games", headers: { cookie }, payload: { title: "Warframe" } });
    assert.equal(online.statusCode, 201, online.body);
    const onlineId = online.json().game.id as string;
    gameIds.push(onlineId);
    assert.equal(online.json().game.gameplayMode, "online");
    assert.equal((await app.inject({ method: "GET", url: `/games/${onlineId}/hosts`, headers: { cookie } })).statusCode, 404);
    assert.ok(!(await app.inject({ method: "GET", url: "/me/games?includePending=1", headers: { cookie } })).json().games
      .some((game: { id: string }) => game.id === onlineId));

    // Simulate an old enabled installation row so reservation must enforce the
    // stored game mode even when a caller bypasses host installation APIs.
    const onlineInstallationId = randomUUID();
    await pool.query(`INSERT INTO installations(id,machine_id,game_id,type,enabled)
      VALUES($1,$2,$3,'executable',true)`, [onlineInstallationId, machineId, onlineId]);
    const directReserve = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie }, payload: {
      installationId: onlineInstallationId, minutes: 15
    } });
    assert.equal(directReserve.statusCode, 409, directReserve.body);
    assert.match(directReserve.json().error, /offline play/);
  } finally {
    if (machineId) await pool.query("DELETE FROM installations WHERE machine_id=$1", [machineId]);
    if (gameIds.length) await pool.query("DELETE FROM games WHERE id=ANY($1::uuid[])", [gameIds]);
    if (machineId) await pool.query("DELETE FROM machines WHERE id=$1", [machineId]);
    if (ownerId) {
      await pool.query("DELETE FROM auth_sessions WHERE user_id=$1", [ownerId]);
      await pool.query("DELETE FROM users WHERE id=$1", [ownerId]);
    }
    await app.close();
  }
});
