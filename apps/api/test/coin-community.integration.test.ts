import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { SessionService } from "../src/sessions.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("community publication keeps personal titles private until owner approval and charges nonowners", async () => {
  await assertIntegrationDatabaseIsolated();
  const adminToken = `community-test-${randomUUID()}`;
  const config = configFromEnv({ ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", FREE_PLAY_ENABLED: "false", ADMIN_TOKEN: adminToken });
  const app = await buildServer(config);
  const suffix = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let ownerMachineId = "";
  let communityGameId = "";
  let communityInstallationId = "";
  let nonownerSessionId = "";
  const sessionIds: string[] = [];
  try {
    const signup = async (name: string) => {
      const response = await app.inject({ method: "POST", url: "/auth/register", payload: {
        name, email: `${name}-${suffix}@example.test`, password: "community-test-password-long"
      } });
      assert.equal(response.statusCode, 201, response.body);
      const user = { id: response.json().user.id as string, cookie: response.headers["set-cookie"] as string };
      userIds.push(user.id);
      return user;
    };
    const owner = await signup("community-owner");
    const player = await signup("community-player");
    const ownerCookie = { cookie: owner.cookie };
    const playerCookie = { cookie: player.cookie };

    const createMachine = async (user: typeof owner, name: string) => {
      const response = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie: user.cookie },
        payload: { name, gpu: "NVIDIA RTX 4060", baseRateCoinUnitsPerHour: 2500 } });
      assert.equal(response.statusCode, 201, response.body);
      const id = response.json().machine.id as string;
      const agent = { authorization: `Bearer ${response.json().agentToken}` };
      const configured = await app.inject({ method: "PATCH", url: `/host/machines/${id}`,
        headers: { cookie: user.cookie }, payload: { hostingEnabled: true } });
      assert.equal(configured.statusCode, 200, configured.body);
      assert.equal(configured.json().machine.personalOnly, false, "community sharing does not require the machine's private-play toggle");
      const heartbeat = await app.inject({ method: "POST", url: `/host/machines/${id}/heartbeat`, headers: agent, payload: {} });
      assert.equal(heartbeat.statusCode, 200, heartbeat.body);
      return { id, agent };
    };

    const ownerMachine = await createMachine(owner, `Community owner PC ${suffix}`);
    ownerMachineId = ownerMachine.id;
    const playerMachine = await createMachine(player, `Community player PC ${suffix}`);

    const created = await app.inject({ method: "POST", url: `/host/machines/${ownerMachine.id}/personal-games`,
      headers: ownerMachine.agent, payload: { title: `Community title ${suffix}`, type: "steam", offlinePlayable: true } });
    assert.equal(created.statusCode, 201, created.body);
    communityGameId = created.json().gameId;
    communityInstallationId = created.json().installation.id;
    const enabled = await app.inject({ method: "PATCH", url: `/host/installations/${communityInstallationId}`,
      headers: ownerMachine.agent, payload: { enabled: true } });
    assert.equal(enabled.statusCode, 200, enabled.body);

    const beforePublish = await app.inject({ method: "GET", url: "/games" });
    assert.ok(!beforePublish.json().games.some((game: any) => game.id === communityGameId));
    const published = await app.inject({ method: "PATCH", url: `/me/games/${communityGameId}`,
      headers: ownerCookie, payload: { communityPublished: true } });
    assert.equal(published.statusCode, 200, published.body);
    assert.equal(published.json().game.communityPublished, true);
    assert.equal(published.json().game.gameplayMode, "offline");
    assert.equal(published.json().game.rightsStatus, "pending", "publication does not change rights status");

    const privateCreated = await app.inject({ method: "POST", url: "/me/games", headers: ownerCookie,
      payload: { title: `Private offline title ${suffix}`, offlinePlayable: true } });
    assert.equal(privateCreated.statusCode, 201, privateCreated.body);
    const privateGameId = privateCreated.json().game.id as string;
    const privateInstallation = await app.inject({ method: "POST", url: `/host/machines/${ownerMachine.id}/installations`,
      headers: ownerCookie, payload: { gameId: privateGameId, type: "steam", enabled: true } });
    assert.equal(privateInstallation.statusCode, 201, privateInstallation.body);
    const privateInstallationId = privateInstallation.json().installation.id as string;

    const blockedCreated = await app.inject({ method: "POST", url: "/me/games", headers: ownerCookie,
      payload: { title: `Blocked offline title ${suffix}`, offlinePlayable: true } });
    assert.equal(blockedCreated.statusCode, 201, blockedCreated.body);
    const blockedGameId = blockedCreated.json().game.id as string;
    const blockedInstallation = await app.inject({ method: "POST", url: `/host/machines/${ownerMachine.id}/installations`,
      headers: ownerCookie, payload: { gameId: blockedGameId, type: "steam", enabled: true } });
    assert.equal(blockedInstallation.statusCode, 201, blockedInstallation.body);
    const blockedInstallationId = blockedInstallation.json().installation.id as string;
    await pool.query("UPDATE games SET rights_status='revoked',community_published=true WHERE id=$1", [blockedGameId]);
    const blockedPublish = await app.inject({ method: "PATCH", url: `/me/games/${blockedGameId}`,
      headers: ownerCookie, payload: { communityPublished: true } });
    assert.equal(blockedPublish.statusCode, 409);

    // Simulate a malformed or legacy cross-owner installation row. Discovery
    // and direct-ID reservation must still enforce creator ownership.
    const crossOwnerInstallationId = randomUUID();
    await pool.query(`INSERT INTO installations(id,machine_id,game_id,type,controller_supported,keyboard_supported,
        mouse_supported,enabled) VALUES($1,$2,$3,'steam',true,true,true,true)`,
      [crossOwnerInstallationId, playerMachine.id, communityGameId]);
    const foreignOnlyCreated = await app.inject({ method: "POST", url: "/me/games", headers: ownerCookie,
      payload: { title: `Foreign machine only title ${suffix}`, offlinePlayable: true } });
    assert.equal(foreignOnlyCreated.statusCode, 201, foreignOnlyCreated.body);
    const foreignOnlyGameId = foreignOnlyCreated.json().game.id as string;
    await pool.query(`INSERT INTO installations(id,machine_id,game_id,type,controller_supported,keyboard_supported,
        mouse_supported,enabled) VALUES($1,$2,$3,'steam',true,true,true,true)`,
      [randomUUID(), playerMachine.id, foreignOnlyGameId]);
    const foreignOnlyPublish = await app.inject({ method: "PATCH", url: `/me/games/${foreignOnlyGameId}`,
      headers: ownerCookie, payload: { communityPublished: true } });
    assert.equal(foreignOnlyPublish.statusCode, 409);
    assert.match(foreignOnlyPublish.json().error, /enable a validated installation on your pc/i);

    const publicCatalog = await app.inject({ method: "GET", url: "/games" });
    const publicTitle = publicCatalog.json().games.find((game: any) => game.id === communityGameId);
    assert.ok(publicTitle, "a published personal offline title is public despite pending publisher rights");
    assert.equal(publicTitle.communityPublished, true);
    assert.equal(publicTitle.rightsStatus, "pending");
    assert.equal(publicTitle.isDemoFree, false, "a shared title does not advertise free playback");
    assert.equal(publicTitle.installedMachines, undefined, "public discovery does not expose private PC names");
    assert.ok(!publicCatalog.json().games.some((game: any) => [privateGameId, blockedGameId].includes(game.id)));
    const ownerLibrary = await app.inject({ method: "GET", url: "/me/games", headers: ownerCookie });
    assert.equal(ownerLibrary.json().games.filter((game: any) => game.id === communityGameId).length, 1,
      "the owner still sees one copy of the published title in their library");
    assert.equal(ownerLibrary.json().games.find((game: any) => game.id === communityGameId).communityPublished, true);
    assert.deepEqual(ownerLibrary.json().games.find((game: any) => game.id === communityGameId).installedMachines,
      [{ id: ownerMachineId, name: `Community owner PC ${suffix}` }],
      "the account library lists its own installation and excludes a malformed cross-owner installation");
    const playerLibrary = await app.inject({ method: "GET", url: "/me/games", headers: playerCookie });
    assert.ok(!playerLibrary.json().games.some((game: any) => game.id === communityGameId),
      "a community title does not become the player's privately owned title");
    const pendingLibrary = await app.inject({ method: "GET", url: "/me/games?includePending=1", headers: ownerCookie });
    assert.ok(pendingLibrary.json().games.some((game: any) => game.id === privateGameId));

    const signedOutHosts = await app.inject({ method: "GET", url: `/games/${communityGameId}/hosts` });
    assert.equal(signedOutHosts.statusCode, 200, signedOutHosts.body);
    assert.deepEqual(signedOutHosts.json().hosts.map((host: any) => host.installationId), [communityInstallationId],
      "only the approved installation on the creator's PC is discoverable");
    assert.equal(signedOutHosts.json().hosts[0].personalFree, false);
    const playerHosts = await app.inject({ method: "GET", url: `/games/${communityGameId}/hosts`, headers: playerCookie });
    assert.equal(playerHosts.statusCode, 200, playerHosts.body);
    assert.equal(playerHosts.json().game.isDemoFree, false, "the game-level free flag cannot waive shared checkout");
    assert.equal(playerHosts.json().hosts[0].personalFree, false);
    assert.equal(playerHosts.json().hosts[0].ownComputerFree, false);
    assert.equal(playerHosts.json().hosts[0].sessionPriceCoinUnits, 500);
    assert.equal(playerHosts.json().hosts[0].hostEarningsCoinUnitsPerSession, 500);
    const ownerHosts = await app.inject({ method: "GET", url: `/games/${communityGameId}/hosts`, headers: ownerCookie });
    assert.equal(ownerHosts.statusCode, 200, ownerHosts.body);
    assert.equal(ownerHosts.json().hosts[0].personalFree, true);
    assert.equal(ownerHosts.json().hosts[0].ownComputerFree, true);
    assert.equal(ownerHosts.json().hosts[0].sessionPriceCoinUnits, 0);

    assert.equal((await app.inject({ method: "GET", url: `/games/${privateGameId}/hosts`, headers: playerCookie })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `/games/${blockedGameId}/hosts`, headers: playerCookie })).statusCode, 404);
    const privateDirect = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: privateInstallationId, minutes: 15 } });
    assert.equal(privateDirect.statusCode, 403, privateDirect.body);
    const blockedDirect = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: blockedInstallationId, minutes: 15 } });
    assert.equal(blockedDirect.statusCode, 409, blockedDirect.body);
    assert.match(blockedDirect.json().error, /not available/i);
    const crossOwnerDirect = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: crossOwnerInstallationId, minutes: 15 } });
    assert.equal(crossOwnerDirect.statusCode, 403, crossOwnerDirect.body);
    const grant = await app.inject({ method: "POST", url: "/admin/coins/grant", headers: { "x-admin-token": adminToken },
      payload: { userId: player.id, amountCoinUnits: 3000, reason: "community integration player grant", idempotencyKey: randomUUID() } });
    assert.equal(grant.statusCode, 200, grant.body);
    const initialPlayerBalance = grant.json().balanceCoinUnits as number;

    const reserved = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: communityInstallationId, minutes: 15 } });
    assert.equal(reserved.statusCode, 201, reserved.body);
    nonownerSessionId = reserved.json().session.id;
    sessionIds.push(nonownerSessionId);
    assert.equal(reserved.json().session.personalOnly, false, "community player does not inherit the owner's private profile");
    assert.equal(reserved.json().session.communityPublished, true);
    const held = reserved.json().quote.amountCoinUnits as number;
    assert.equal(held, 500, "a nonowner pays the flat price for a community personal title");
    assert.equal(reserved.json().quote.coinPricingMode, "fixed_per_session");
    assert.equal(reserved.json().session.isDemoFree, false,
      "a community title marked demo-free in storage is paid when played on another owner's PC");
    const paid = await app.inject({ method: "POST", url: `/sessions/${nonownerSessionId}/payment/coins`,
      headers: playerCookie, payload: {} });
    assert.equal(paid.statusCode, 200, paid.body);
    assert.equal(paid.json().session.status, "payment_confirmed");

    const service = new SessionService(config);
    for (const status of ["host_connected", "game_launched", "player_connected"] as const) {
      await service.advance(nonownerSessionId, ownerMachine.id, status);
    }
    const active = await service.markPlaybackReady(nonownerSessionId, player.id);
    assert.equal(active.personalOnly, false);
    assert.equal(active.communityPublished, true);
    await pool.query("UPDATE sessions SET active_at=now()-interval '30 seconds' WHERE id=$1", [nonownerSessionId]);
    const ended = await service.end(nonownerSessionId, "player_end");
    assert.equal(ended.status, "settled");
    assert.equal(ended.chargeCoinUnits, 500);
    assert.equal(ended.hostEarningsCoinUnits, 500);
    const playerWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: playerCookie });
    const ownerWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: ownerCookie });
    assert.equal(playerWallet.json().balanceCoinUnits, initialPlayerBalance - 500);
    assert.equal(ownerWallet.json().earnedCoinUnits, 500);
    const ledger = await pool.query("SELECT user_id,kind,delta FROM coin_ledger WHERE session_id=$1 ORDER BY kind", [nonownerSessionId]);
    assert.deepEqual(ledger.rows.map((row) => [row.user_id, row.kind, Number(row.delta)]), [
      [owner.id, "session_earn", ended.hostEarningsCoinUnits],
      [player.id, "session_spend", -held]
    ]);

    const playerBalanceBeforeUnpublishRace = playerWallet.json().balanceCoinUnits as number;
    const waiting = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: communityInstallationId, minutes: 15 } });
    assert.equal(waiting.statusCode, 201, waiting.body);
    const waitingSessionId = waiting.json().session.id as string;
    sessionIds.push(waitingSessionId);
    const unpublish = await app.inject({ method: "PATCH", url: `/me/games/${communityGameId}`,
      headers: ownerCookie, payload: { communityPublished: false } });
    assert.equal(unpublish.statusCode, 200, unpublish.body);
    assert.equal(unpublish.json().game.communityPublished, false);
    const rejectedPayment = await app.inject({ method: "POST", url: `/sessions/${waitingSessionId}/payment/coins`,
      headers: playerCookie, payload: {} });
    assert.equal(rejectedPayment.statusCode, 409, rejectedPayment.body);
    assert.match(rejectedPayment.json().error, /no longer available/i);
    const balanceAfterRejectedPayment = await app.inject({ method: "GET", url: "/coins/wallet", headers: playerCookie });
    assert.equal(balanceAfterRejectedPayment.json().balanceCoinUnits, playerBalanceBeforeUnpublishRace,
      "unpublishing before payment does not debit the player's wallet");
    await service.end(waitingSessionId, "player_end");
    assert.ok(!(await app.inject({ method: "GET", url: "/games" })).json().games.some((game: any) => game.id === communityGameId));
    assert.equal((await app.inject({ method: "GET", url: `/games/${communityGameId}/hosts`, headers: playerCookie })).statusCode, 404);

    const ownerReservation = await app.inject({ method: "POST", url: "/sessions/reserve", headers: ownerCookie,
      payload: { installationId: communityInstallationId, minutes: 15 } });
    assert.equal(ownerReservation.statusCode, 201, ownerReservation.body);
    const ownerSessionId = ownerReservation.json().session.id as string;
    sessionIds.push(ownerSessionId);
    assert.equal(ownerReservation.json().quote.amountCoinUnits, 0);
    assert.equal(ownerReservation.json().session.personalOnly, true);
    assert.equal(ownerReservation.json().session.communityPublished, false);
    assert.equal(ownerReservation.json().session.ownComputerFree, true);
    assert.equal(ownerReservation.json().session.isDemoFree, true);
    const ownerBalanceBeforeRejectedCoins = (await app.inject({ method: "GET", url: "/coins/wallet", headers: ownerCookie })).json().balanceCoinUnits;
    const freeCoinPayment = await app.inject({ method: "POST", url: `/sessions/${ownerSessionId}/payment/coins`,
      headers: ownerCookie, payload: {} });
    assert.equal(freeCoinPayment.statusCode, 409);
    assert.match(freeCoinPayment.json().error, /free personal sessions/i);
    assert.equal((await app.inject({ method: "GET", url: "/coins/wallet", headers: ownerCookie })).json().balanceCoinUnits,
      ownerBalanceBeforeRejectedCoins);
    const freePayment = await app.inject({ method: "POST", url: `/sessions/${ownerSessionId}/payment/free`, headers: ownerCookie });
    assert.equal(freePayment.statusCode, 200, freePayment.body);
    for (const status of ["host_connected", "game_launched", "player_connected"] as const) {
      await service.advance(ownerSessionId, ownerMachine.id, status);
    }
    await service.markPlaybackReady(ownerSessionId, owner.id);
    const freeEnded = await service.end(ownerSessionId, "player_end");
    assert.equal(freeEnded.status, "settled");
    const ownPcLedger = await pool.query("SELECT kind,delta FROM coin_ledger WHERE session_id=$1", [ownerSessionId]);
    assert.equal(ownPcLedger.rowCount, 0, "own-PC playback neither debits nor earns coins");
    await assert.rejects(pool.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,session_id)
      VALUES($1,$2,500,'session_earn',$3)`, [randomUUID(), owner.id, ownerSessionId]), /cannot earn from their own PC/);
    assert.equal((await app.inject({ method: "GET", url: "/coins/wallet", headers: ownerCookie })).json().balanceCoinUnits,
      ownerBalanceBeforeRejectedCoins, "own-PC playback adds no self-play bonus");
  } finally {
    for (const sessionId of sessionIds) {
      try { await new SessionService(config).end(sessionId, "host_stop"); } catch { /* Cleanup only for unfinished test sessions. */ }
    }
    await app.close();
  }
});
