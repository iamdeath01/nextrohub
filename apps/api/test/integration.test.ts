import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";
import { tokenHash } from "../src/security.js";
import WebSocket from "ws";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("PostgreSQL coin-only public quotes, free own-PC sessions, rights gates, and WebSocket lifecycle", async () => {
  await assertIntegrationDatabaseIsolated();
  const config = configFromEnv({ ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", FREE_PLAY_ENABLED: "false", PLAYER_RECONNECT_GRACE_MS: "100",
    CLOUDFLARE_TURN_KEY_ID: "", CLOUDFLARE_TURN_API_TOKEN: "" });
  const app = await buildServer(config);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const wsBase = `ws://127.0.0.1:${address.port}`;
  const suffix = randomUUID().slice(0, 8);
  const gameId = randomUUID();
  const pendingGameId = randomUUID();
  let hostId = "", playerId = "", machineId = "", personalGameId = "";
  let sessionId = "", publicSessionId = "";
  let hostWs: WebSocket | null = null, playerWs: WebSocket | null = null;
  try {
    const register = async (name: string) => {
      const response = await app.inject({ method: "POST", url: "/auth/register",
        payload: { name, email: `${name}-${suffix}@example.test`, password: "strong-test-password" } });
      assert.equal(response.statusCode, 201, response.body);
      return { user: response.json().user as { id: string }, cookie: response.headers["set-cookie"] as string };
    };
    const host = await register("host"); hostId = host.user.id;
    const playerSessionToken = randomUUID();
    playerId = randomUUID();
    await pool.query("INSERT INTO users(id,name,email,password_hash) VALUES($1,'zero-balance player',$2,'fixture-only')",
      [playerId, `player-${suffix}@example.test`]);
    await pool.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [tokenHash(playerSessionToken), playerId]);
    const player = { cookie: `p2play_session=${playerSessionToken}` };
    const machine = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie: host.cookie },
      payload: { name: "Campus PC", gpu: "NVIDIA RTX 4060", baseRateCoinUnitsPerHour: 2500 } });
    assert.equal(machine.statusCode, 201, machine.body);
    machineId = machine.json().machine.id;
    const agentToken = machine.json().agentToken as string;
    const agentHeaders = { authorization: `Bearer ${agentToken}` };
    await pool.query(`INSERT INTO games(id,title,rights_status,is_demo_free,rights_evidence_url,cleared_at,gameplay_mode)
      VALUES($1,'Integration free fixture','cleared',true,'integration-test-only',now(),'offline')`, [gameId]);
    const publicInstall = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
      headers: agentHeaders, payload: { gameId, type: "executable", enabled: true } });
    assert.equal(publicInstall.statusCode, 201, publicInstall.body);
    const publicInstallationId = publicInstall.json().installation.id as string;
    await pool.query("INSERT INTO games(id,title,rights_status,gameplay_mode) VALUES($1,$2,'pending','offline')", [pendingGameId, `Pending game ${suffix}`]);
    const pendingInstall = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
      headers: agentHeaders, payload: { gameId: pendingGameId, type: "executable", enabled: true } });
    assert.equal(pendingInstall.statusCode, 201, pendingInstall.body);
    await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`, headers: agentHeaders, payload: { hostingEnabled: true } });
    await app.inject({ method: "POST", url: `/host/machines/${machineId}/heartbeat`, headers: agentHeaders, payload: {} });

    const catalog = await app.inject({ method: "GET", url: "/games" });
    assert.equal(catalog.statusCode, 200, catalog.body);
    assert.ok(catalog.json().games.find((game: any) => game.id === gameId)?.availableHosts >= 1);
    const hostList = await app.inject({ method: "GET", url: `/games/${gameId}/hosts` });
    const listedHost = hostList.json().hosts.find((item: any) => item.machineId === machineId);
    assert.ok(listedHost);
    assert.equal(listedHost.rateCoinUnitsPerHour, 0);
    assert.equal(listedHost.baseRateCoinUnitsPerHour, 0);
    assert.equal(listedHost.sessionPriceCoinUnits, 500);
    assert.equal(listedHost.currency, "COIN");

    const pendingReservation = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: player.cookie },
      payload: { installationId: pendingInstall.json().installation.id, minutes: 15 } });
    assert.equal(pendingReservation.statusCode, 403);
    const publicReservation = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: player.cookie },
      payload: { installationId: publicInstallationId, minutes: 15 } });
    assert.equal(publicReservation.statusCode, 201, publicReservation.body);
    publicSessionId = publicReservation.json().session.id;
    assert.equal(publicReservation.json().quote.currency, "COIN");
    assert.equal(publicReservation.json().quote.coinPricingMode, "fixed_per_session");
    assert.equal(publicReservation.json().quote.sessionPriceCoinUnits, 500);
    assert.equal(publicReservation.json().quote.amountCoinUnits, 500);
    assert.equal(publicReservation.json().quote.hardwareBaseCoinUnitsPerHour, 0);
    assert.equal(publicReservation.json().session.isDemoFree, false,
      "a demo-marked title is still charged when the player uses another account's PC");
    const cashOrder = await app.inject({ method: "POST", url: `/sessions/${publicSessionId}/payment/order`, headers: { cookie: player.cookie } });
    assert.equal(cashOrder.statusCode, 409);
    assert.match(cashOrder.json().error, /Cash checkout is disabled/);
    const legacyMock = await app.inject({ method: "POST", url: `/sessions/${publicSessionId}/payment/mock`, headers: { cookie: player.cookie } });
    assert.equal(legacyMock.statusCode, 409);
    const noWalletPayment = await app.inject({ method: "POST", url: `/sessions/${publicSessionId}/payment/coins`, headers: { cookie: player.cookie }, payload: {} });
    assert.equal(noWalletPayment.statusCode, 402);
    const rejectedPaidFreeVerify = await app.inject({ method: "POST", url: `/sessions/${publicSessionId}/payment/free`, headers: { cookie: player.cookie } });
    assert.equal(rejectedPaidFreeVerify.statusCode, 409);
    assert.match(rejectedPaidFreeVerify.json().error, /Cash checkout is disabled/);
    const cancelPublic = await app.inject({ method: "POST", url: `/sessions/${publicSessionId}/end`, headers: { cookie: player.cookie }, payload: {} });
    assert.equal(cancelPublic.statusCode, 200, cancelPublic.body);
    assert.equal(cancelPublic.json().session.status, "usage_finalized");
    assert.equal(cancelPublic.json().session.currency, "COIN");
    const noCashOrder = await pool.query("SELECT id FROM payment_orders WHERE session_id=$1", [publicSessionId]);
    assert.equal(noCashOrder.rowCount, 0);

    const personal = await app.inject({ method: "POST", url: "/me/games", headers: { cookie: host.cookie },
      payload: { title: `Personal free game ${suffix}`, offlinePlayable: true } });
    assert.equal(personal.statusCode, 201, personal.body);
    personalGameId = personal.json().game.id;
    const personalInstall = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
      headers: agentHeaders, payload: { gameId: personalGameId, type: "executable", enabled: true } });
    assert.equal(personalInstall.statusCode, 201, personalInstall.body);
    const personalInstallationId = personalInstall.json().installation.id as string;
    const freeReserve = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: host.cookie },
      payload: { installationId: personalInstallationId, minutes: 15 } });
    assert.equal(freeReserve.statusCode, 201, freeReserve.body);
    sessionId = freeReserve.json().session.id;
    assert.equal(freeReserve.json().quote.amountCoinUnits, 0, "the machine owner can play their personal game free");
    const queryOnlyClose = await new Promise<number>((resolve, reject) => {
      const queryOnly = new WebSocket(`${wsBase}/ws/host?machineId=${machineId}&token=${agentToken}`);
      const timer = setTimeout(() => { queryOnly.terminate(); reject(new Error("Query-token connection stayed open")); }, 2000);
      queryOnly.once("close", (code) => { clearTimeout(timer); resolve(code); });
      queryOnly.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    assert.equal(queryOnlyClose, 1008);
    hostWs = new WebSocket(`${wsBase}/ws/host?machineId=${machineId}`, { headers: { Authorization: `Bearer ${agentToken}` } });
    const hostSignals: any[] = [];
    hostWs.on("message", (data) => hostSignals.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => { hostWs!.once("open", resolve); hostWs!.once("error", reject); });

    const freeOrder = await app.inject({ method: "POST", url: `/sessions/${sessionId}/payment/order`, headers: { cookie: host.cookie } });
    assert.equal(freeOrder.statusCode, 200);
    assert.equal(freeOrder.json().mode, "free");
    const freePayment = await app.inject({ method: "POST", url: `/sessions/${sessionId}/payment/free`, headers: { cookie: host.cookie } });
    assert.equal(freePayment.statusCode, 200, freePayment.body);
    await waitFor(() => hostSignals.some((message) => message.type === "session_start"));
    assert.equal(hostSignals.find((message) => message.type === "session_start").payload.installationId, personalInstallationId);
    playerWs = new WebSocket(`${wsBase}/ws/player?sessionId=${sessionId}`, {
      headers: { Cookie: host.cookie.split(";")[0], Origin: "http://localhost:3000" }
    });
    const playerSignals: any[] = [];
    playerWs.on("message", (data) => playerSignals.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => { playerWs!.once("open", resolve); playerWs!.once("error", reject); });
    playerWs.send(JSON.stringify({ type: "offer", sessionId, payload: { sdp: "offer-sdp" } }));
    await waitFor(() => hostSignals.some((message) => message.type === "offer"));
    hostWs.send(JSON.stringify({ type: "answer", sessionId, payload: { sdp: "answer-sdp" } }));
    await waitFor(() => playerSignals.some((message) => message.type === "answer"));
    assert.equal(playerSignals.find((message) => message.type === "answer").payload.sdp, "answer-sdp");
    for (const status of ["host_connected", "game_launched", "player_connected"]) {
      hostWs.send(JSON.stringify({ type: "status", sessionId, payload: { status } }));
      await waitFor(() => hostSignals.some((message) => message.type === "session_status" && message.payload.status === status));
    }
    hostWs.send(JSON.stringify({ type: "status", sessionId, payload: { status: "active" } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const beforePlayback = await app.inject({ method: "GET", url: `/sessions/${sessionId}`, headers: { cookie: host.cookie } });
    assert.equal(beforePlayback.json().session.status, "player_connected");
    playerWs.send(JSON.stringify({ type: "playback_ready", sessionId, payload: {} }));
    await waitFor(() => playerSignals.some((message) => message.type === "session_status" && message.payload.status === "active"));
    const activeSignal = playerSignals.find((message) => message.type === "session_status" && message.payload.status === "active");
    assert.equal(typeof activeSignal.payload.activeAt, "string");
    assert.equal(activeSignal.payload.startedAt, activeSignal.payload.activeAt);
    assert.equal(activeSignal.payload.playbackReadyAt, activeSignal.payload.activeAt);
    hostWs.send(JSON.stringify({ type: "transport_failed", sessionId, payload: { reason: "peer_failed" } }));
    await waitFor(() => playerSignals.some((message) => message.type === "transport_failed"));
    assert.equal(playerSignals.find((message) => message.type === "transport_failed").payload.reason, "peer_failed");
    const overflowClose = new Promise<number>((resolve) => playerWs!.once("close", (code) => resolve(code)));
    for (let i = 0; i < 40; i++) playerWs.send(JSON.stringify({ type: "offer", sessionId, payload: { sdp: `offer-${i}` } }));
    assert.equal(await overflowClose, 1008, "unbounded player signal queue is refused");
    playerWs = null;
    await waitForAsync(async () => {
      const response = await app.inject({ method: "GET", url: `/sessions/${sessionId}`, headers: { cookie: host.cookie } });
      return response.json().session.endReason === "player_end" && response.json().session.status === "settled";
    });
    hostWs.close(); hostWs = null;
    const disconnected = await app.inject({ method: "GET", url: `/sessions/${sessionId}`, headers: { cookie: host.cookie } });
    assert.equal(disconnected.json().session.endReason, "player_end");
    assert.equal(disconnected.json().session.status, "settled");
  } finally {
    playerWs?.close(); hostWs?.close();
    const sessionIds = [sessionId, publicSessionId].filter(Boolean);
    if (sessionIds.length) {
      await pool.query("DELETE FROM payment_orders WHERE session_id=ANY($1::uuid[])", [sessionIds]);
      await pool.query("DELETE FROM sessions WHERE id=ANY($1::uuid[])", [sessionIds]);
    }
    if (machineId) await pool.query("DELETE FROM installations WHERE machine_id=$1", [machineId]);
    if (personalGameId) await pool.query("DELETE FROM games WHERE id=$1", [personalGameId]);
    await pool.query("DELETE FROM games WHERE id=$1 OR id=$2", [gameId, pendingGameId]);
    if (machineId) await pool.query("DELETE FROM machines WHERE id=$1", [machineId]);
    if (hostId || playerId) {
      await pool.query("DELETE FROM auth_sessions WHERE user_id=ANY($1::uuid[])", [[hostId, playerId].filter(Boolean)]);
      await pool.query(`DELETE FROM users u WHERE id=ANY($1::uuid[])
        AND NOT EXISTS (SELECT 1 FROM coin_issuances i WHERE i.recipient_id=u.id)`, [[hostId, playerId].filter(Boolean)]);
    }
    await app.close();
  }
});

async function waitFor(check: () => boolean): Promise<void> {
  const until = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > until) throw new Error("WebSocket message timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForAsync(check: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("Async condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
