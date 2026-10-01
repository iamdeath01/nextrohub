import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { SessionService } from "../src/sessions.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";
import WebSocket from "ws";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;
const DEMO_ID = randomUUID();

integration("PostgreSQL free demo, paid mock proration, rights gate and host fault", async () => {
  await assertIntegrationDatabaseIsolated();
  const config = configFromEnv({ ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", PLAYER_RECONNECT_GRACE_MS: "100",
    CLOUDFLARE_TURN_KEY_ID: "", CLOUDFLARE_TURN_API_TOKEN: "" });
  const app = await buildServer(config);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const wsBase = `ws://127.0.0.1:${address.port}`;
  const suffix = randomUUID().slice(0, 8);
  let hostId = "", playerId = "", machineId = "", paidGameId = "";
  let hostWs: WebSocket | null = null, playerWs: WebSocket | null = null;
  try {
    const register = async (name: string) => {
      const response = await app.inject({ method: "POST", url: "/auth/register",
        payload: { name, email: `${name}-${suffix}@example.test`, password: "strong-test-password" } });
      assert.equal(response.statusCode, 201, response.body);
      return { user: response.json().user as { id: string }, cookie: response.headers["set-cookie"] as string };
    };
    const host = await register("host"); hostId = host.user.id;
    const player = await register("player"); playerId = player.user.id;
    const machine = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie: host.cookie },
      payload: { name: "Campus PC", gpu: "NVIDIA RTX 4060", basePricePerHourPaise: 2500 } });
    assert.equal(machine.statusCode, 201, machine.body);
    machineId = machine.json().machine.id;
    const agentToken = machine.json().agentToken as string;
    await pool.query(`INSERT INTO games(id,title,rights_status,is_demo_free,rights_evidence_url,cleared_at)
      VALUES($1,'Integration free fixture','cleared',true,'integration-test-only',now())`, [DEMO_ID]);
    const agentHeaders = { authorization: `Bearer ${agentToken}` };
    const demoInstall = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
      headers: agentHeaders, payload: { gameId: DEMO_ID, type: "executable", enabled: true } });
    assert.equal(demoInstall.statusCode, 201, demoInstall.body);
    const demoInstallationId = demoInstall.json().installation.id as string;
    await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`, headers: agentHeaders,
      payload: { hostingEnabled: true } });
    const agentStatus = async () => app.inject({ method: "GET",
      url: `/host/machines/${machineId}/agent-status`, headers: agentHeaders });
    assert.equal((await agentStatus()).json().hostingEnabled, true);
    assert.equal((await app.inject({ method: "GET",
      url: `/host/machines/${machineId}/agent-status` })).statusCode, 401);
    await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`, headers: agentHeaders,
      payload: { hostingEnabled: false } });
    assert.equal((await agentStatus()).json().hostingEnabled, false);
    await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`, headers: agentHeaders,
      payload: { hostingEnabled: true } });
    await app.inject({ method: "POST", url: `/host/machines/${machineId}/heartbeat`, headers: agentHeaders, payload: {} });
    const catalog = await app.inject({ method: "GET", url: "/games" });
    assert.equal(catalog.statusCode, 200, catalog.body);
    assert.ok(catalog.json().games.find((game: any) => game.id === DEMO_ID)?.availableHosts >= 1);
    const hosts = await app.inject({ method: "GET", url: `/games/${DEMO_ID}/hosts` });
    assert.ok(hosts.json().hosts.some((item: any) => item.machineId === machineId));
    const demoReservation = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: player.cookie },
      payload: { installationId: demoInstallationId, minutes: 15 } });
    assert.equal(demoReservation.statusCode, 201, demoReservation.body);
    assert.equal(demoReservation.json().quote.amountPaise, 0);
    const demoSessionId = demoReservation.json().session.id as string;
    const duplicate = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: player.cookie },
      payload: { installationId: demoInstallationId, minutes: 15 } });
    assert.equal(duplicate.statusCode, 409);
    const demoOrder = await app.inject({ method: "POST", url: `/sessions/${demoSessionId}/payment/order`, headers: { cookie: player.cookie } });
    assert.equal(demoOrder.json().mode, "free");
    const free = await app.inject({ method: "POST", url: `/sessions/${demoSessionId}/payment/free`, headers: { cookie: player.cookie } });
    assert.equal(free.statusCode, 200, free.body);
    assert.equal(free.json().session.status, "payment_confirmed");
    const queryOnlyClose = await new Promise<number>((resolve, reject) => {
      const queryOnly = new WebSocket(`${wsBase}/ws/host?machineId=${machineId}&token=${agentToken}`);
      const timer = setTimeout(() => { queryOnly.terminate(); reject(new Error("Query-token connection stayed open")); }, 2000);
      queryOnly.once("close", (code) => { clearTimeout(timer); resolve(code); });
      queryOnly.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    assert.equal(queryOnlyClose, 1008);
    hostWs = new WebSocket(`${wsBase}/ws/host?machineId=${machineId}`, {
      headers: { Authorization: `Bearer ${agentToken}` }
    });
    const hostSignals: any[] = [];
    hostWs.on("message", (data) => hostSignals.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => { hostWs!.once("open", resolve); hostWs!.once("error", reject); });
    await waitFor(() => hostSignals.some((message) => message.type === "session_start"));
    assert.equal(hostSignals.find((message) => message.type === "session_start").payload.installationId, demoInstallationId);
    playerWs = new WebSocket(`${wsBase}/ws/player?sessionId=${demoSessionId}`, {
      headers: { Cookie: player.cookie.split(";")[0], Origin: "http://localhost:3000" }
    });
    const playerSignals: any[] = [];
    playerWs.on("message", (data) => playerSignals.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => { playerWs!.once("open", resolve); playerWs!.once("error", reject); });
    playerWs.send(JSON.stringify({ type: "offer", sessionId: demoSessionId, payload: { sdp: "offer-sdp" } }));
    await waitFor(() => hostSignals.some((message) => message.type === "offer"));
    hostWs.send(JSON.stringify({ type: "answer", sessionId: demoSessionId, payload: { sdp: "answer-sdp" } }));
    await waitFor(() => playerSignals.some((message) => message.type === "answer"));
    assert.equal(playerSignals.find((message) => message.type === "answer").payload.sdp, "answer-sdp");
    for (const status of ["host_connected", "game_launched", "player_connected"]) {
      hostWs.send(JSON.stringify({ type: "status", sessionId: demoSessionId, payload: { status } }));
      await waitFor(() => hostSignals.some((message) => message.type === "session_status" && message.payload.status === status));
    }
    hostWs.send(JSON.stringify({ type: "status", sessionId: demoSessionId, payload: { status: "active" } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const beforePlayback = await app.inject({ method: "GET", url: `/sessions/${demoSessionId}`, headers: { cookie: player.cookie } });
    assert.equal(beforePlayback.json().session.status, "player_connected");
    playerWs.send(JSON.stringify({ type: "playback_ready", sessionId: demoSessionId, payload: {} }));
    await waitFor(() => playerSignals.some((message) => message.type === "session_status" && message.payload.status === "active"));
    const activeSignal = playerSignals.find((message) => message.type === "session_status" && message.payload.status === "active");
    assert.equal(typeof activeSignal.payload.activeAt, "string", "active status carries the authoritative timer anchor");
    assert.equal(activeSignal.payload.startedAt, activeSignal.payload.activeAt, "legacy startedAt agrees with the billing anchor");
    assert.equal(activeSignal.payload.playbackReadyAt, activeSignal.payload.activeAt, "playback readiness is anchored with activation");
    hostWs.send(JSON.stringify({ type: "transport_failed", sessionId: demoSessionId, payload: { reason: "peer_failed" } }));
    await waitFor(() => playerSignals.some((message) => message.type === "transport_failed"));
    assert.equal(playerSignals.find((message) => message.type === "transport_failed").payload.reason, "peer_failed");
    const recoverable = await app.inject({ method: "GET", url: `/sessions/${demoSessionId}`, headers: { cookie: player.cookie } });
    assert.ok(["payment_confirmed", "game_launched", "player_connected", "active"].includes(recoverable.json().session.status));
    const overflowClose = new Promise<number>((resolve) => playerWs!.once("close", (code) => resolve(code)));
    for (let i = 0; i < 40; i++) playerWs.send(JSON.stringify({ type: "offer", sessionId: demoSessionId, payload: { sdp: `offer-${i}` } }));
    assert.equal(await overflowClose, 1008, "unbounded player signal queue is refused");
    playerWs = null;
    await waitForAsync(async () => {
      const response = await app.inject({ method: "GET", url: `/sessions/${demoSessionId}`, headers: { cookie: player.cookie } });
      return response.json().session.endReason === "player_end" && response.json().session.status === "settled";
    });
    hostWs.close(); hostWs = null;
    const disconnected = await app.inject({ method: "GET", url: `/sessions/${demoSessionId}`, headers: { cookie: player.cookie } });
    assert.equal(disconnected.json().session.endReason, "player_end");
    assert.equal(disconnected.json().session.status, "settled");

    paidGameId = randomUUID();
    await pool.query("INSERT INTO games(id,title,rights_status,rights_evidence_url,cleared_at) VALUES($1,$2,'cleared','integration-test-only',now())", [paidGameId, `Test game ${suffix}`]);
    const paidInstall = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
      headers: agentHeaders, payload: { gameId: paidGameId, type: "executable", enabled: true } });
    assert.equal(paidInstall.statusCode, 201, paidInstall.body);
    const paidInstallationId = paidInstall.json().installation.id as string;
    const pendingGameId = randomUUID();
    await pool.query("INSERT INTO games(id,title,rights_status) VALUES($1,$2,'pending')", [pendingGameId, `Pending game ${suffix}`]);
    const pendingInstall = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
      headers: agentHeaders, payload: { gameId: pendingGameId, type: "executable", enabled: true } });
    const pendingReservation = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: player.cookie },
      payload: { installationId: pendingInstall.json().installation.id, minutes: 15 } });
    assert.equal(pendingReservation.statusCode, 403);
    const paidReserve = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: player.cookie },
      payload: { installationId: paidInstallationId, minutes: 15 } });
    assert.equal(paidReserve.statusCode, 201, paidReserve.body);
    const paidSessionId = paidReserve.json().session.id as string;
    const paidOrder = await app.inject({ method: "POST", url: `/sessions/${paidSessionId}/payment/order`, headers: { cookie: player.cookie } });
    assert.equal(paidOrder.json().mode, "mock");
    const paid = await app.inject({ method: "POST", url: `/sessions/${paidSessionId}/payment/mock`, headers: { cookie: player.cookie } });
    assert.equal(paid.statusCode, 200, paid.body);
    const replay = await app.inject({ method: "POST", url: `/sessions/${paidSessionId}/payment/mock`, headers: { cookie: player.cookie } });
    assert.equal(replay.json().session.id, paidSessionId);
    const service = new SessionService(config);
    for (const status of ["host_connected", "game_launched", "player_connected"] as const) {
      await service.advance(paidSessionId, machineId, status);
    }
    await assert.rejects(service.advance(paidSessionId, machineId, "active"), (error: any) => error.statusCode === 409);
    await service.markPlaybackReady(paidSessionId, playerId);
    await pool.query("UPDATE sessions SET active_at=now()-interval '5 minutes' WHERE id=$1", [paidSessionId]);
    const ended = await app.inject({ method: "POST", url: `/sessions/${paidSessionId}/end`, headers: { cookie: player.cookie }, payload: {} });
    assert.equal(ended.statusCode, 200, ended.body);
    assert.ok([208, 209].includes(ended.json().session.chargeAmountPaise));
    assert.equal(ended.json().session.refundAmountPaise,
      ended.json().session.prepayAmountPaise - ended.json().session.chargeAmountPaise);
    const earning = await pool.query("SELECT amount_paise,status FROM earnings WHERE session_id=$1", [paidSessionId]);
    assert.equal(earning.rows[0].amount_paise, ended.json().session.chargeAmountPaise);
    assert.equal(earning.rows[0].status, "mock");

    const faultReserve = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: player.cookie },
      payload: { installationId: paidInstallationId, minutes: 15 } });
    assert.equal(faultReserve.statusCode, 201, faultReserve.body);
    const faultId = faultReserve.json().session.id as string;
    await app.inject({ method: "POST", url: `/sessions/${faultId}/payment/order`, headers: { cookie: player.cookie } });
    await app.inject({ method: "POST", url: `/sessions/${faultId}/payment/mock`, headers: { cookie: player.cookie } });
    const fault = await app.inject({ method: "POST", url: `/sessions/${faultId}/end`, headers: agentHeaders,
      payload: { reason: "host_fault" } });
    assert.equal(fault.json().session.chargeAmountPaise, 0);
    assert.equal(fault.json().session.refundAmountPaise, fault.json().session.prepayAmountPaise);
    const noPayout = await pool.query("SELECT session_id FROM earnings WHERE session_id=$1", [faultId]);
    assert.equal(noPayout.rowCount, 0);
  } finally {
    playerWs?.close(); hostWs?.close();
    if (playerId) {
      await pool.query("DELETE FROM earnings WHERE owner_id=$1", [hostId]);
      await pool.query("DELETE FROM payment_orders WHERE session_id IN (SELECT id FROM sessions WHERE player_id=$1)", [playerId]);
      await pool.query("DELETE FROM sessions WHERE player_id=$1", [playerId]);
    }
    if (machineId) {
      await pool.query("DELETE FROM installations WHERE machine_id=$1", [machineId]);
      await pool.query("DELETE FROM machines WHERE id=$1", [machineId]);
    }
    await pool.query("DELETE FROM games WHERE id=$1 OR title IN ($2,$3)", [DEMO_ID, `Test game ${suffix}`, `Pending game ${suffix}`]);
    if (hostId || playerId) {
      await pool.query("DELETE FROM auth_sessions WHERE user_id IN ($1,$2)", [hostId || null, playerId || null]);
      await pool.query("DELETE FROM users WHERE id IN ($1,$2)", [hostId || null, playerId || null]);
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
