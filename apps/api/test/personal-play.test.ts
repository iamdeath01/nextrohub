import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";
import { tokenHash } from "../src/security.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("owner-only game stays hidden, reserves free and rejects other accounts", async () => {
  await assertIntegrationDatabaseIsolated();
  const adminToken = `personal-test-${randomUUID()}`;
  const app = await buildServer(configFromEnv({ ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", FREE_PLAY_ENABLED: "false", ADMIN_TOKEN: adminToken }));
  const suffix = randomUUID().slice(0, 8);
  let ownerId = "", strangerId = "", machineId = "", gameId = "", valorantId = "", sessionId = "";
  try {
    const register = async (name: string) => {
      const response = await app.inject({ method: "POST", url: "/auth/register", payload: {
        name, email: `${name}-${suffix}@example.test`, password: "strong-test-password" } });
      assert.equal(response.statusCode, 201, response.body);
      return { id: response.json().user.id as string, cookie: response.headers["set-cookie"] as string,
        email: response.json().user.email as string, recoveryCode: response.json().recoveryCode as string };
    };
    const owner = await register("personal-owner"); ownerId = owner.id;
    const recoveryDigest = await pool.query("SELECT recovery_code_hash FROM users WHERE id=$1", [owner.id]);
    assert.equal(recoveryDigest.rows[0].recovery_code_hash, tokenHash(owner.recoveryCode));
    assert.notEqual(recoveryDigest.rows[0].recovery_code_hash, owner.recoveryCode);
    assert.match(owner.cookie, /p2play_session=/);
    assert.match(owner.cookie, /Max-Age=31536000/i, "signup opts into a persistent one-year cookie");
    assert.match(owner.cookie, /httponly/i);
    const ownerToken = owner.cookie.match(/p2play_session=([^;]+)/)?.[1];
    assert.ok(ownerToken);
    const signupExpiry = await pool.query("SELECT expires_at FROM auth_sessions WHERE token_hash=$1", [tokenHash(ownerToken)]);
    assert.ok(new Date(signupExpiry.rows[0].expires_at).getTime() > Date.now() + 364 * 86_400_000);
    await pool.query("UPDATE auth_sessions SET expires_at=now()+interval '30 days' WHERE token_hash=$1", [tokenHash(ownerToken)]);
    const restoredAccount = await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: owner.cookie } });
    assert.equal(restoredAccount.json().user.id, owner.id);
    assert.match(restoredAccount.headers["set-cookie"] as string, /Max-Age=31536000/i,
      "a valid old session receives a renewed persistent cookie");
    const renewedExpiry = await pool.query("SELECT expires_at FROM auth_sessions WHERE token_hash=$1", [tokenHash(ownerToken)]);
    assert.ok(new Date(renewedExpiry.rows[0].expires_at).getTime() > Date.now() + 364 * 86_400_000,
      "a valid /auth/me session with fewer than 335 days left is renewed to 365 days");
    const persistentLogin = await app.inject({ method: "POST", url: "/auth/login", payload: {
      email: owner.email, password: "strong-test-password"
    } });
    assert.equal(persistentLogin.statusCode, 200, persistentLogin.body);
    const loginCookie = persistentLogin.headers["set-cookie"] as string;
    assert.match(loginCookie, /Max-Age=31536000/i);
    const loginToken = loginCookie.match(/p2play_session=([^;]+)/)?.[1];
    assert.ok(loginToken);
    const loginExpiry = await pool.query("SELECT expires_at FROM auth_sessions WHERE token_hash=$1", [tokenHash(loginToken)]);
    assert.ok(new Date(loginExpiry.rows[0].expires_at).getTime() > Date.now() + 364 * 86_400_000,
      "login creates a database session with the same one-year lifetime");
    const stranger = await register("personal-stranger"); strangerId = stranger.id;
    const machine = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie: owner.cookie },
      payload: { name: "Private PC", gpu: "NVIDIA RTX 4060" } });
    assert.equal(machine.statusCode, 201, machine.body);
    machineId = machine.json().machine.id;
    const agentHeaders = { authorization: `Bearer ${machine.json().agentToken as string}` };
    const privateMode = await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`,
      headers: { cookie: owner.cookie }, payload: { personalOnly: true, hostingEnabled: true } });
    assert.equal(privateMode.statusCode, 200, privateMode.body);
    assert.equal(privateMode.json().machine.personalOnly, true);
    const game = await app.inject({ method: "POST", url: "/me/games", headers: { cookie: owner.cookie },
      payload: { title: `My game ${suffix}`, offlinePlayable: true } });
    assert.equal(game.statusCode, 201, game.body); gameId = game.json().game.id;
    const install = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
      headers: agentHeaders, payload: { gameId, type: "executable", enabled: true } });
    assert.equal(install.statusCode, 201, install.body);
    const installationId = install.json().installation.id;
    await app.inject({ method: "POST", url: `/host/machines/${machineId}/heartbeat`, headers: agentHeaders, payload: {} });
    // Reproduce legacy RE9 imports that were marked shared before their rights were cleared.
    await pool.query("UPDATE games SET shared_free=true WHERE id=$1", [gameId]);
    const ownerLegacyHosts = await app.inject({ method: "GET", url: `/games/${gameId}/hosts`, headers: { cookie: owner.cookie } });
    assert.equal(ownerLegacyHosts.statusCode, 200, ownerLegacyHosts.body);
    assert.equal(ownerLegacyHosts.json().game.sharedFree, false);
    assert.equal(ownerLegacyHosts.json().game.rightsStatus, "pending");
    assert.equal(ownerLegacyHosts.json().hosts.length, 1);
    const legacyOwnerLibrary = await app.inject({ method: "GET", url: "/me/games", headers: { cookie: owner.cookie } });
    const legacyOwnerGame = legacyOwnerLibrary.json().games.find((item: { id: string }) => item.id === gameId);
    assert.equal(legacyOwnerGame.sharedFree, false);
    assert.equal(legacyOwnerGame.rightsStatus, "pending");
    const pendingNonOwnerHosts = await app.inject({ method: "GET", url: `/games/${gameId}/hosts`, headers: { cookie: stranger.cookie } });
    assert.equal(pendingNonOwnerHosts.statusCode, 404);
    const legacyOwnerReserve = await app.inject({ method: "POST", url: "/sessions/reserve",
      headers: { cookie: owner.cookie }, payload: { installationId, minutes: 15 } });
    assert.equal(legacyOwnerReserve.statusCode, 201, legacyOwnerReserve.body);
    const legacySessionId = legacyOwnerReserve.json().session.id as string;
    const legacyFreeVerify = await app.inject({ method: "POST", url: `/sessions/${legacySessionId}/payment/free`, headers: { cookie: owner.cookie } });
    assert.equal(legacyFreeVerify.statusCode, 200, legacyFreeVerify.body);
    assert.equal(legacyFreeVerify.json().session.currency, "COIN");
    const implicitFreeOrder = await pool.query("SELECT provider,amount_coin_units FROM payment_orders WHERE session_id=$1", [legacySessionId]);
    assert.equal(implicitFreeOrder.rows[0].provider, "free");
    assert.equal(Number(implicitFreeOrder.rows[0].amount_coin_units), 0);
    assert.equal((await app.inject({ method: "POST", url: `/sessions/${legacySessionId}/end`, headers: { cookie: owner.cookie } })).statusCode, 200);
    await pool.query("DELETE FROM payment_orders WHERE session_id=$1", [legacySessionId]);
    await pool.query("DELETE FROM sessions WHERE id=$1", [legacySessionId]);
    const catalog = await app.inject({ method: "GET", url: "/games" });
    assert.ok(!catalog.json().games.some((item: { id: string }) => item.id === gameId));
    const ownerGames = await app.inject({ method: "GET", url: "/me/games", headers: { cookie: owner.cookie } });
    assert.ok(ownerGames.json().games.some((item: { id: string; availableHosts: number }) => item.id === gameId && item.availableHosts === 1));
    const strangerGames = await app.inject({ method: "GET", url: "/me/games", headers: { cookie: stranger.cookie } });
    assert.ok(!strangerGames.json().games.some((item: { id: string }) => item.id === gameId));
    const strangerHosts = await app.inject({ method: "GET", url: `/games/${gameId}/hosts`, headers: { cookie: stranger.cookie } });
    assert.equal(strangerHosts.statusCode, 404);
    const strangerReserve = await app.inject({ method: "POST", url: "/sessions/reserve",
      headers: { cookie: stranger.cookie }, payload: { installationId, minutes: 15 } });
    assert.equal(strangerReserve.statusCode, 403);
    const sharing = await app.inject({ method: "PATCH", url: `/me/games/${gameId}`,
      headers: { cookie: owner.cookie }, payload: { sharedFree: true } });
    assert.equal(sharing.statusCode, 409, sharing.body);
    const pendingPublicHosts = await app.inject({ method: "GET", url: `/games/${gameId}/hosts`, headers: { cookie: stranger.cookie } });
    assert.equal(pendingPublicHosts.statusCode, 404);
    const cleared = await app.inject({ method: "POST", url: `/admin/games/${gameId}/clear`, headers: { "x-admin-token": adminToken },
      payload: { rightsEvidenceUrl: "https://rights.example.test/approval" } });
    assert.equal(cleared.statusCode, 200, cleared.body);
    const allowedSharing = await app.inject({ method: "PATCH", url: `/me/games/${gameId}`,
      headers: { cookie: owner.cookie }, payload: { sharedFree: true } });
    assert.equal(allowedSharing.statusCode, 200, allowedSharing.body);
    assert.equal(allowedSharing.json().game.sharedFree, true);
    const sharedCatalog = await app.inject({ method: "GET", url: "/games" });
    assert.ok(sharedCatalog.json().games.some((item: { id: string; availableHosts: number }) => item.id === gameId && item.availableHosts === 1));
    const sharedHosts = await app.inject({ method: "GET", url: `/games/${gameId}/hosts` });
    assert.equal(sharedHosts.statusCode, 200, sharedHosts.body);
    assert.equal(sharedHosts.json().hosts.length, 1);
    const ownerHosts = await app.inject({ method: "GET", url: `/games/${gameId}/hosts`, headers: { cookie: owner.cookie } });
    assert.equal(ownerHosts.json().hosts.length, 1);
    const valorant = await app.inject({ method: "POST", url: "/me/games", headers: { cookie: owner.cookie },
      payload: { title: "VALORANT" } });
    assert.equal(valorant.statusCode, 201, valorant.body); valorantId = valorant.json().game.id;
    const deniedValorantShare = await app.inject({ method: "PATCH", url: `/me/games/${valorantId}`,
      headers: { cookie: owner.cookie }, payload: { sharedFree: true } });
    assert.equal(deniedValorantShare.statusCode, 409, deniedValorantShare.body);
    const reserve = await app.inject({ method: "POST", url: "/sessions/reserve",
      headers: { cookie: owner.cookie }, payload: { installationId, minutes: 15 } });
    assert.equal(reserve.statusCode, 201, reserve.body);
    assert.equal(reserve.json().quote.amountCoinUnits, 0); sessionId = reserve.json().session.id;
    const ownerHistory = await app.inject({ method: "GET", url: "/me/sessions", headers: { cookie: owner.cookie } });
    assert.ok(ownerHistory.json().sessions.some((item: { id: string }) => item.id === sessionId));
    const strangerHistory = await app.inject({ method: "GET", url: "/me/sessions", headers: { cookie: stranger.cookie } });
    assert.ok(!strangerHistory.json().sessions.some((item: { id: string }) => item.id === sessionId));
    const order = await app.inject({ method: "POST", url: `/sessions/${sessionId}/payment/order`, headers: { cookie: owner.cookie } });
    assert.equal(order.json().mode, "free");
    const start = await app.inject({ method: "POST", url: `/sessions/${sessionId}/payment/free`, headers: { cookie: owner.cookie } });
    assert.equal(start.statusCode, 200, start.body);
    assert.match(owner.recoveryCode, /^[A-Za-z0-9_-]{43}$/);
    const rowLock = await pool.connect();
    let loginRequest: Promise<any> | undefined;
    let recoveryRequest: Promise<any> | undefined;
    const waitForLockWaiter = async (marker: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const result = await pool.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type='Lock' AND query LIKE $1) AS waiting`, [`%${marker}%`]);
        if (result.rows[0].waiting) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.fail(`database did not observe the ${marker} request waiting on the account lock`);
    };
    let recovered: any;
    let oldLogin: any;
    try {
      await rowLock.query("BEGIN");
      await rowLock.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner.id]);
      loginRequest = app.inject({ method: "POST", url: "/auth/login", payload: {
        email: owner.email, password: "strong-test-password"
      } });
      await waitForLockWaiter("auth-login-lock");
      recoveryRequest = app.inject({ method: "POST", url: "/auth/recover", payload: {
        email: owner.email, recoveryCode: owner.recoveryCode, newPassword: "recovered-account-password"
      } });
      await waitForLockWaiter("auth-recover-lock");
      await rowLock.query("COMMIT");
      [oldLogin, recovered] = await Promise.all([loginRequest, recoveryRequest]);
    } finally {
      try { await rowLock.query("ROLLBACK"); } catch { /* Transaction may already be committed. */ }
      rowLock.release();
      await Promise.allSettled([loginRequest, recoveryRequest].filter((pending): pending is Promise<any> => Boolean(pending)));
    }
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.equal(oldLogin.statusCode, 200, oldLogin.body);
    assert.notEqual(recovered.json().recoveryCode, owner.recoveryCode);
    const recoveredCookie = recovered.headers["set-cookie"] as string;
    assert.match(recoveredCookie, /Max-Age=31536000/i);
    const recoveredToken = recoveredCookie.match(/p2play_session=([^;]+)/)?.[1];
    assert.ok(recoveredToken);
    const recoveredExpiry = await pool.query("SELECT expires_at FROM auth_sessions WHERE token_hash=$1", [tokenHash(recoveredToken)]);
    assert.ok(new Date(recoveredExpiry.rows[0].expires_at).getTime() > Date.now() + 364 * 86_400_000,
      "account recovery issues a matching one-year server-side session");
    assert.equal((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: owner.cookie } })).json().user, null);
    assert.equal((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: oldLogin.headers["set-cookie"] as string } })).json().user, null);
    assert.equal((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: recoveredCookie } })).json().user.id, owner.id);
    const invalidEmail = await app.inject({ method: "POST", url: "/auth/recover", payload: {
      email: `absent-${suffix}@example.test`, recoveryCode: owner.recoveryCode, newPassword: "recovered-account-password"
    } });
    const replayedCode = await app.inject({ method: "POST", url: "/auth/recover", payload: {
      email: owner.email, recoveryCode: owner.recoveryCode, newPassword: "recovered-account-password"
    } });
    assert.equal(invalidEmail.statusCode, 400);
    assert.equal(invalidEmail.body, replayedCode.body);
    const badRotate = await app.inject({ method: "POST", url: "/auth/recovery-code/rotate", headers: { cookie: recoveredCookie },
      payload: { currentPassword: "incorrect-password" } });
    assert.equal(badRotate.statusCode, 401);
    const rotated = await app.inject({ method: "POST", url: "/auth/recovery-code/rotate", headers: { cookie: recoveredCookie },
      payload: { currentPassword: "recovered-account-password" } });
    assert.equal(rotated.statusCode, 200, rotated.body);
    assert.notEqual(rotated.json().recoveryCode, recovered.json().recoveryCode);
    const recoveryFinalized = await pool.query("SELECT status,end_reason FROM sessions WHERE id=$1", [sessionId]);
    assert.equal(recoveryFinalized.rows[0].status, "settled");
    assert.equal(recoveryFinalized.rows[0].end_reason, "player_end");
    const logout = await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: recoveredCookie } });
    assert.equal(logout.statusCode, 200, logout.body);
    assert.match(logout.headers["set-cookie"] as string, /Max-Age=0/i);
    assert.equal((await pool.query("SELECT 1 FROM auth_sessions WHERE token_hash=$1", [tokenHash(recoveredToken)])).rowCount, 0,
      "logout still revokes the server-side session");
    assert.equal((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: owner.cookie } })).json().user, null);
    const finalized = await pool.query("SELECT status,end_reason FROM sessions WHERE id=$1", [sessionId]);
    assert.equal(finalized.rows[0].status, "settled");
    assert.equal(finalized.rows[0].end_reason, "player_end");
    const ended = await app.inject({ method: "GET", url: `/sessions/${sessionId}`, headers: { cookie: stranger.cookie } });
    assert.equal(ended.statusCode, 403);
    const strangerToken = stranger.cookie.match(/p2play_session=([^;]+)/)?.[1];
    assert.ok(strangerToken);
    await pool.query("UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [tokenHash(strangerToken)]);
    const expiredMe = await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: stranger.cookie } });
    assert.deepEqual(expiredMe.json(), { user: null }, "expired persistent sessions are not accepted");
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
    if (valorantId) await pool.query("DELETE FROM games WHERE id=$1", [valorantId]);
    for (const id of [ownerId, strangerId].filter(Boolean)) {
      await pool.query("DELETE FROM auth_sessions WHERE user_id=$1", [id]);
    }
    await app.close();
  }
});
