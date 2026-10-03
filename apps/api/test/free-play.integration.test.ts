import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";
import { tokenHash } from "../src/security.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("free community play lets a zero-wallet player launch a published personal title", async () => {
  await assertIntegrationDatabaseIsolated();
  const config = configFromEnv({ ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", FREE_PLAY_ENABLED: "true" });
  const app = await buildServer(config);
  const suffix = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let machineId = "";
  let communityGameId = "";
  let privateGameId = "";
  let communityInstallationId = "";
  let privateInstallationId = "";
  let sessionId = "";
  try {
    const fixtureUser = async (name: string) => {
      const id = randomUUID();
      const sessionToken = randomUUID();
      await pool.query("INSERT INTO users(id,name,email,password_hash) VALUES($1,$2,$3,'fixture-only')",
        [id, name, `${name}-${suffix}@example.test`]);
      await pool.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [tokenHash(sessionToken), id]);
      userIds.push(id);
      return { id, cookie: `p2play_session=${sessionToken}` };
    };
    const owner = await fixtureUser("free-host");
    const player = await fixtureUser("free-player");

    const createdMachine = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie: owner.cookie },
      payload: { name: `Free play host ${suffix}`, gpu: "NVIDIA RTX 4060", baseRateCoinUnitsPerHour: 2500 } });
    assert.equal(createdMachine.statusCode, 201, createdMachine.body);
    machineId = createdMachine.json().machine.id;
    const agent = { authorization: `Bearer ${createdMachine.json().agentToken}` };
    assert.equal(createdMachine.json().machine.personalOnly, false);
    assert.equal((await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`,
      headers: { cookie: owner.cookie }, payload: { hostingEnabled: true } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: `/host/machines/${machineId}/heartbeat`, headers: agent, payload: {} })).statusCode, 200);

    const createdCommunityGame = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`,
      headers: agent, payload: { title: `Free community title ${suffix}`, type: "steam", offlinePlayable: true } });
    assert.equal(createdCommunityGame.statusCode, 201, createdCommunityGame.body);
    communityGameId = createdCommunityGame.json().gameId;
    communityInstallationId = createdCommunityGame.json().installation.id;
    assert.equal((await app.inject({ method: "PATCH", url: `/host/installations/${communityInstallationId}`,
      headers: agent, payload: { enabled: true } })).statusCode, 200);
    const publish = await app.inject({ method: "PATCH", url: `/me/games/${communityGameId}`,
      headers: { cookie: owner.cookie }, payload: { communityPublished: true } });
    assert.equal(publish.statusCode, 200, publish.body);
    assert.equal(publish.json().game.personalOnly, true, "publishing keeps the title's personal ownership flag");
    assert.equal(publish.json().game.communityPublished, true);

    const privateGame = await app.inject({ method: "POST", url: "/me/games", headers: { cookie: owner.cookie },
      payload: { title: `Still private ${suffix}`, offlinePlayable: true } });
    assert.equal(privateGame.statusCode, 201, privateGame.body);
    privateGameId = privateGame.json().game.id;
    const privateInstall = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
      headers: { cookie: owner.cookie }, payload: { gameId: privateGameId, type: "steam", enabled: true } });
    assert.equal(privateInstall.statusCode, 201, privateInstall.body);
    privateInstallationId = privateInstall.json().installation.id;

    const platformConfig = await app.inject({ method: "GET", url: "/platform/config" });
    assert.equal(platformConfig.json().freePlayEnabled, true);
    const catalog = await app.inject({ method: "GET", url: "/games" });
    const listedGame = catalog.json().games.find((game: any) => game.id === communityGameId);
    assert.ok(listedGame);
    assert.equal(listedGame.fromPriceCoinUnits, 0);
    assert.equal(listedGame.baseRateCoinUnitsPerHour, 0);

    const anonymousHosts = await app.inject({ method: "GET", url: `/games/${communityGameId}/hosts` });
    assert.equal(anonymousHosts.statusCode, 200, anonymousHosts.body);
    const listedHost = anonymousHosts.json().hosts.find((host: any) => host.installationId === communityInstallationId);
    assert.ok(listedHost);
    assert.equal(listedHost.personalFree, false);
    assert.equal(listedHost.launchFree, true);
    assert.equal(listedHost.pricePerHourCoinUnits, 0);
    assert.equal(listedHost.rateCoinUnitsPerHour, 0);
    assert.equal(listedHost.potentialHostEarningsCoinUnitsPerHour, 0);

    const privateDenied = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: player.cookie },
      payload: { installationId: privateInstallationId, minutes: 15 } });
    assert.equal(privateDenied.statusCode, 403, privateDenied.body);

    const walletBefore = await app.inject({ method: "GET", url: "/coins/wallet", headers: { cookie: player.cookie } });
    assert.equal(walletBefore.statusCode, 200, walletBefore.body);
    assert.equal(walletBefore.json().balanceCoinUnits, 0);
    const reserve = await app.inject({ method: "POST", url: "/sessions/reserve", headers: { cookie: player.cookie },
      payload: { installationId: communityInstallationId, minutes: 15 } });
    assert.equal(reserve.statusCode, 201, reserve.body);
    sessionId = reserve.json().session.id;
    assert.equal(reserve.json().quote.amountCoinUnits, 0);
    assert.equal(reserve.json().quote.rateCoinUnitsPerHour, 0);
    assert.equal(reserve.json().quote.baseRateCoinUnitsPerHour, 0);
    assert.equal(reserve.json().session.currency, "COIN");
    assert.equal(reserve.json().session.rateCoinUnitsPerHour, 0);
    assert.equal(reserve.json().session.prepayCoinUnits, 0);
    assert.equal(reserve.json().session.gameReferencePriceCoinUnits, 0);
    assert.equal(reserve.json().session.personalOnly, false, "a community player does not inherit the owner's private profile");
    assert.equal(reserve.json().session.communityPublished, true);

    const stored = await pool.query(`SELECT currency_code,rate_coin_units_per_hour,base_rate_coin_units_per_hour,prepay_coin_units
      FROM sessions WHERE id=$1`, [sessionId]);
    assert.equal(stored.rows[0].currency_code, "COIN");
    assert.equal(Number(stored.rows[0].rate_coin_units_per_hour), 0);
    assert.equal(Number(stored.rows[0].base_rate_coin_units_per_hour), 0);
    assert.equal(Number(stored.rows[0].prepay_coin_units), 0);
    const freePayment = await app.inject({ method: "POST", url: `/sessions/${sessionId}/payment/free`, headers: { cookie: player.cookie } });
    assert.equal(freePayment.statusCode, 200, freePayment.body);
    assert.equal(freePayment.json().session.status, "payment_confirmed");
    assert.equal(freePayment.json().session.personalOnly, false);
    const walletAfter = await app.inject({ method: "GET", url: "/coins/wallet", headers: { cookie: player.cookie } });
    assert.equal(walletAfter.json().balanceCoinUnits, 0);
    const order = await pool.query("SELECT provider,amount_coin_units FROM payment_orders WHERE session_id=$1", [sessionId]);
    assert.equal(order.rows[0].provider, "free");
    assert.equal(Number(order.rows[0].amount_coin_units), 0);
    const publishedGameState = await pool.query("SELECT personal_only,community_published FROM games WHERE id=$1", [communityGameId]);
    assert.deepEqual(publishedGameState.rows[0], { personal_only: true, community_published: true });
    const machinePrivacy = await pool.query("SELECT personal_only FROM machines WHERE id=$1", [machineId]);
    assert.equal(machinePrivacy.rows[0].personal_only, false);
  } finally {
    if (sessionId) {
      await pool.query("DELETE FROM payment_orders WHERE session_id=$1", [sessionId]);
      await pool.query("DELETE FROM sessions WHERE id=$1", [sessionId]);
    }
    if (machineId) {
      await pool.query("DELETE FROM installations WHERE machine_id=$1", [machineId]);
      await pool.query("DELETE FROM machines WHERE id=$1", [machineId]);
    }
    if (communityGameId || privateGameId) {
      await pool.query("DELETE FROM games WHERE id=ANY($1::uuid[])", [[communityGameId, privateGameId].filter(Boolean)]);
    }
    for (const id of userIds) {
      await pool.query("DELETE FROM auth_sessions WHERE user_id=$1", [id]);
      await pool.query("DELETE FROM users WHERE id=$1", [id]);
    }
    await app.close();
  }
});
