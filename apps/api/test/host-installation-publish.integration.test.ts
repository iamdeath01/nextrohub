import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("an installation can publish only its owner's validated offline game", async () => {
  await assertIntegrationDatabaseIsolated();
  const app = await buildServer(configFromEnv({
    ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", FREE_PLAY_ENABLED: "false"
  }));
  const suffix = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  const machineIds: string[] = [];
  const gameIds: string[] = [];
  try {
    const signup = async (name: string) => {
      const response = await app.inject({ method: "POST", url: "/auth/register", payload: {
        name: `${name}-${suffix}`, email: `${name}-${suffix}@example.test`, password: "strong-test-password"
      } });
      assert.equal(response.statusCode, 201, response.body);
      const user = { id: response.json().user.id as string, cookie: response.headers["set-cookie"] as string };
      userIds.push(user.id);
      return user;
    };
    const createMachine = async (cookie: string, name: string) => {
      const response = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie }, payload: {
        name: `${name}-${suffix}`, gpu: "NVIDIA RTX 4060"
      } });
      assert.equal(response.statusCode, 201, response.body);
      const machine = { id: response.json().machine.id as string,
        agent: { authorization: `Bearer ${response.json().agentToken as string}` } };
      machineIds.push(machine.id);
      return machine;
    };

    const owner = await signup("installation-publish-owner");
    const otherOwner = await signup("installation-publish-other");
    const ownerMachine = await createMachine(owner.cookie, "Publish owner PC");
    const otherMachine = await createMachine(otherOwner.cookie, "Other owner PC");
    const createGame = async (title: string, offlinePlayable = true) => {
      const response = await app.inject({ method: "POST", url: "/me/games", headers: { cookie: owner.cookie },
        payload: offlinePlayable ? { title, offlinePlayable: true } : { title } });
      assert.equal(response.statusCode, 201, response.body);
      const gameId = response.json().game.id as string;
      gameIds.push(gameId);
      return gameId;
    };
    const createInstallation = async (machineId: string, agent: { authorization: string }, gameId: string, enabled: boolean) => {
      const response = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`,
        headers: agent, payload: { gameId, type: "executable", enabled } });
      assert.equal(response.statusCode, 201, response.body);
      return response.json().installation.id as string;
    };
    const publish = (installationId: string, agent: { authorization: string }) => app.inject({
      method: "POST", url: `/host/installations/${installationId}/publish`, headers: agent
    });

    const disabledGameId = await createGame(`Disabled offline ${suffix}`);
    const disabledInstallationId = await createInstallation(ownerMachine.id, ownerMachine.agent, disabledGameId, false);
    const disabled = await publish(disabledInstallationId, ownerMachine.agent);
    assert.equal(disabled.statusCode, 409, disabled.body);
    assert.equal(disabled.json().error, "Enable this installation after a successful capture test before publishing it");

    const onlineGameId = await createGame("Warframe", false);
    const onlineInstallationId = await createInstallation(ownerMachine.id, ownerMachine.agent, onlineGameId, false);
    await pool.query("UPDATE installations SET enabled=true WHERE id=$1", [onlineInstallationId]);
    const online = await publish(onlineInstallationId, ownerMachine.agent);
    assert.equal(online.statusCode, 409, online.body);
    assert.match(online.json().error, /offline play/);

    const blockedGameId = await createGame(`Revoked offline ${suffix}`);
    const blockedInstallationId = await createInstallation(ownerMachine.id, ownerMachine.agent, blockedGameId, true);
    await pool.query("UPDATE games SET rights_status='revoked' WHERE id=$1", [blockedGameId]);
    const blocked = await publish(blockedInstallationId, ownerMachine.agent);
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.match(blocked.json().error, /blocked from community play/);

    const unsupportedGameId = await createGame(`No keyboard ${suffix}`);
    const unsupportedInstallationId = await createInstallation(ownerMachine.id, ownerMachine.agent, unsupportedGameId, true);
    await pool.query("UPDATE installations SET keyboard_supported=false WHERE id=$1", [unsupportedInstallationId]);
    const unsupported = await publish(unsupportedInstallationId, ownerMachine.agent);
    assert.equal(unsupported.statusCode, 409, unsupported.body);
    assert.match(unsupported.json().error, /keyboard and mouse input/);

    const crossOwnerGameId = await createGame(`Cross owner offline ${suffix}`);
    const crossOwnerInstallationId = randomUUID();
    await pool.query(`INSERT INTO installations(id,machine_id,game_id,type,enabled,keyboard_supported,mouse_supported)
      VALUES($1,$2,$3,'executable',true,true,true)`,
      [crossOwnerInstallationId, otherMachine.id, crossOwnerGameId]);
    const crossOwner = await publish(crossOwnerInstallationId, otherMachine.agent);
    assert.equal(crossOwner.statusCode, 403, crossOwner.body);
    assert.match(crossOwner.json().error, /creator.*own pc/i);

    const publishableGameId = await createGame(`Capture tested game ${suffix}`);
    const publishableInstallationId = await createInstallation(ownerMachine.id, ownerMachine.agent, publishableGameId, true);
    const privateOtherGameId = await createGame(`Private other game ${suffix}`);
    await createInstallation(ownerMachine.id, ownerMachine.agent, privateOtherGameId, true);
    const ownerBefore = await pool.query("SELECT created_by,personal_only,rights_status FROM games WHERE id=$1", [publishableGameId]);

    assert.equal((await publish(publishableInstallationId, otherMachine.agent)).statusCode, 401,
      "another machine's agent cannot publish a valid installation on this PC");
    assert.equal((await app.inject({ method: "POST", url: `/host/installations/${publishableInstallationId}/publish`,
      headers: { cookie: otherOwner.cookie } })).statusCode, 403,
      "another signed-in owner cannot publish this PC's game");

    const published = await publish(publishableInstallationId, ownerMachine.agent);
    assert.equal(published.statusCode, 200, published.body);
    assert.equal(published.json().installation.game.communityPublished, true);
    assert.equal(published.json().installation.game.rightsStatus, "pending",
      "community publication is allowed while ordinary rights review remains pending");
    const repeated = await publish(publishableInstallationId, ownerMachine.agent);
    assert.equal(repeated.statusCode, 200, repeated.body);
    assert.equal(repeated.json().installation.game.communityPublished, true, "publishing is idempotent");

    const ownerAfter = await pool.query(`SELECT created_by,personal_only,rights_status,community_published
      FROM games WHERE id=$1`, [publishableGameId]);
    assert.equal(ownerAfter.rows[0].created_by, ownerBefore.rows[0].created_by, "publishing does not change ownership");
    assert.equal(ownerAfter.rows[0].personal_only, true);
    assert.equal(ownerAfter.rows[0].rights_status, "pending");
    assert.equal(ownerAfter.rows[0].community_published, true);
    const otherGame = await pool.query("SELECT community_published FROM games WHERE id=$1", [privateOtherGameId]);
    assert.equal(otherGame.rows[0].community_published, false,
      "publishing one installation does not publish the owner's other private game");
  } finally {
    if (machineIds.length || gameIds.length) {
      await pool.query(`DELETE FROM installations WHERE machine_id=ANY($1::uuid[]) OR game_id=ANY($2::uuid[])`,
        [machineIds, gameIds]);
    }
    if (gameIds.length) await pool.query("DELETE FROM games WHERE id=ANY($1::uuid[])", [gameIds]);
    if (machineIds.length) await pool.query("DELETE FROM machines WHERE id=ANY($1::uuid[])", [machineIds]);
    for (const userId of userIds) await pool.query("DELETE FROM auth_sessions WHERE user_id=$1", [userId]);
    await app.close();
  }
});
