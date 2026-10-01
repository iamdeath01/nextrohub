import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { SessionService } from "../src/sessions.js";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("coin grants, transfers, reservation spending and usage settlement are atomic", async () => {
  await assertIntegrationDatabaseIsolated();
  const adminToken = `coin-test-${randomUUID()}`;
  const config = configFromEnv({ ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", ADMIN_TOKEN: adminToken });
  const app = await buildServer(config);
  const suffix = randomUUID().slice(0, 8);
  const users: string[] = [];
  let machineId = "", gameId = "", personalGameId = "", sessionId = "";
  try {
    const databaseRoles = await pool.query("SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])", [["anon", "authenticated"]]);
    const apiSchema = (await pool.query("SELECT current_schema() AS schema")).rows[0].schema as string;
    const rlsCanary = randomUUID();
    await pool.query("INSERT INTO users(id,name,email,password_hash) VALUES($1,'API boundary canary',$2,'not-a-login-hash')",
      [rlsCanary, `api-boundary-${rlsCanary}@example.test`]);
    for (const { rolname } of databaseRoles.rows) {
      const client = await pool.connect();
      try {
        await client.query(`SET ROLE ${rolname}`);
        const role = await client.query("SELECT current_user AS name");
        assert.equal(role.rows[0].name, rolname);
        for (const table of ["users", "sessions", "coin_ledger"]) {
          const qualified = `"${apiSchema.replaceAll('"', '""')}"."${table}"`;
          const tableOid = await pool.query("SELECT to_regclass($1)::oid AS oid", [qualified]);
          assert.ok(tableOid.rows[0].oid, `test table ${qualified} exists`);
          const privilege = await client.query(`SELECT
            has_table_privilege(current_user,$1::oid,'SELECT') AS can_select,
            has_table_privilege(current_user,$1::oid,'INSERT') AS can_insert,
            has_table_privilege(current_user,$1::oid,'UPDATE') AS can_update,
            has_table_privilege(current_user,$1::oid,'DELETE') AS can_delete`,
            [tableOid.rows[0].oid]);
          assert.deepEqual(privilege.rows[0], { can_select: false, can_insert: false, can_update: false, can_delete: false },
            `${rolname} must have no direct data privileges on ${qualified}`);
          if (table === "users") {
            await assert.rejects(client.query(`SELECT id FROM ${qualified} WHERE id=$1`, [rlsCanary]),
              /permission denied|row-level security|schema/i);
          }
        }
        await client.query("RESET ROLE");
      } finally {
        try { await client.query("RESET ROLE"); } catch { /* The connection may be in an aborted transaction. */ }
        client.release();
      }
    }
    const signup = async (name: string) => {
      const response = await app.inject({ method: "POST", url: "/auth/register", payload: {
        name, email: `${name}-${suffix}@example.test`, password: "coin-test-password-long"
      } });
      assert.equal(response.statusCode, 201, response.body);
      users.push(response.json().user.id);
      return { id: response.json().user.id as string, cookie: response.headers["set-cookie"] as string };
    };
    const host = await signup("coin-host");
    const player = await signup("coin-player");
    const recipient = await signup("coin-recipient");
    const hostCookie = { cookie: host.cookie };
    const playerCookie = { cookie: player.cookie };
    const machine = await app.inject({ method: "POST", url: "/host/machines", headers: hostCookie,
      payload: { name: "Coin test PC", gpu: "NVIDIA RTX 4060", basePricePerHourPaise: 2500 } });
    assert.equal(machine.statusCode, 201, machine.body);
    machineId = machine.json().machine.id;
    const agent = { authorization: `Bearer ${machine.json().agentToken}` };
    const personal = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`, headers: agent,
      payload: { title: `Owner game ${suffix}`, type: "executable" } });
    assert.equal(personal.statusCode, 201, personal.body);
    personalGameId = personal.json().gameId;
    assert.equal(personal.json().installation.enabled, false);
    assert.equal(personal.json().installation.controllerSupported, false);
    const installationMetadata = await app.inject({ method: "GET",
      url: `/host/installations/${personal.json().installation.id}`, headers: agent });
    assert.equal(installationMetadata.statusCode, 200, installationMetadata.body);
    assert.equal(installationMetadata.json().installation.game.personalOnly, true);
    assert.equal(installationMetadata.json().installation.game.title, `Owner game ${suffix}`);
    assert.equal((await app.inject({ method: "GET", url: `/host/installations/${personal.json().installation.id}`,
      headers: { cookie: recipient.cookie } })).statusCode, 403);
    const otherMachine = await app.inject({ method: "POST", url: "/host/machines", headers: { cookie: recipient.cookie },
      payload: { name: "Other test PC", gpu: "NVIDIA RTX 4060", basePricePerHourPaise: 2500 } });
    assert.equal(otherMachine.statusCode, 201, otherMachine.body);
    const otherAgent = { authorization: `Bearer ${otherMachine.json().agentToken}` };
    assert.equal((await app.inject({ method: "GET", url: `/host/installations/${personal.json().installation.id}`,
      headers: otherAgent })).statusCode, 401);
    const personalReplay = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`, headers: agent,
      payload: { title: `Owner game ${suffix}`, type: "executable" } });
    assert.equal(personalReplay.statusCode, 200, personalReplay.body);
    assert.equal(personalReplay.json().gameId, personalGameId);
    const re9Host = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`, headers: agent,
      payload: { title: "Resident Evil Requiem", type: "steam" } });
    assert.equal(re9Host.statusCode, 201, re9Host.body);
    const re9Recipient = await app.inject({ method: "POST", url: `/host/machines/${otherMachine.json().machine.id}/personal-games`, headers: otherAgent,
      payload: { title: "Resident Evil Requiem", type: "steam" } });
    assert.equal(re9Recipient.statusCode, 201, re9Recipient.body);
    assert.notEqual(re9Recipient.json().gameId, re9Host.json().gameId);
    const re9Replay = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`, headers: agent,
      payload: { title: "resident evil requiem", type: "steam" } });
    assert.equal(re9Replay.statusCode, 200, re9Replay.body);
    assert.equal(re9Replay.json().gameId, re9Host.json().gameId);
    const hostLibrary = await app.inject({ method: "GET", url: "/me/games", headers: hostCookie });
    const recipientLibrary = await app.inject({ method: "GET", url: "/me/games", headers: { cookie: recipient.cookie } });
    assert.ok(hostLibrary.json().games.some((item: any) => item.id === re9Host.json().gameId));
    assert.ok(!hostLibrary.json().games.some((item: any) => item.id === re9Recipient.json().gameId));
    assert.ok(recipientLibrary.json().games.some((item: any) => item.id === re9Recipient.json().gameId));
    assert.ok(!recipientLibrary.json().games.some((item: any) => item.id === re9Host.json().gameId));
    const publicCatalog = await app.inject({ method: "GET", url: "/games" });
    assert.ok(!publicCatalog.json().games.some((item: any) => [re9Host.json().gameId, re9Recipient.json().gameId].includes(item.id)));
    const publicTitle = `Public test title ${suffix}`;
    assert.equal((await app.inject({ method: "POST", url: "/host/games", headers: hostCookie,
      payload: { title: publicTitle } })).statusCode, 201);
    assert.equal((await app.inject({ method: "POST", url: "/host/games", headers: { cookie: recipient.cookie },
      payload: { title: publicTitle.toUpperCase() } })).statusCode, 409);
    const privatePersonal = await app.inject({ method: "GET", url: "/me/games", headers: hostCookie });
    assert.ok(privatePersonal.json().games.some((item: any) => item.id === personalGameId));
    const pathRejected = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`, headers: agent,
      payload: { title: `Path game ${suffix}`, type: "executable", executablePath: "C:\\private\\game.exe" } });
    assert.equal(pathRejected.statusCode, 400);
    gameId = randomUUID();
    await pool.query("INSERT INTO games(id,title,rights_status,rights_evidence_url,cleared_at) VALUES($1,$2,'cleared','coin-integration-test',now())", [gameId, `Coin test ${suffix}`]);
    const installation = await app.inject({ method: "POST", url: `/host/machines/${machineId}/installations`, headers: agent,
      payload: { gameId, type: "executable", enabled: true } });
    assert.equal(installation.statusCode, 201, installation.body);
    const capabilityUpdate = await app.inject({ method: "PATCH", url: `/host/installations/${installation.json().installation.id}`,
      headers: agent, payload: { enabled: true, controllerSupported: true, keyboardSupported: true, mouseSupported: true } });
    assert.equal(capabilityUpdate.statusCode, 200, capabilityUpdate.body);
    assert.equal(capabilityUpdate.json().installation.controllerSupported, true);
    assert.equal(capabilityUpdate.json().installation.keyboardSupported, true);
    assert.equal(capabilityUpdate.json().installation.mouseSupported, true);
    const malformedCapability = await app.inject({ method: "PATCH", url: `/host/installations/${installation.json().installation.id}`,
      headers: agent, payload: { enabled: true, mouseSupported: "yes" } });
    assert.equal(malformedCapability.statusCode, 400);
    await app.inject({ method: "PATCH", url: `/host/machines/${machineId}`, headers: agent, payload: { hostingEnabled: true } });
    await app.inject({ method: "POST", url: `/host/machines/${machineId}/heartbeat`, headers: agent, payload: {} });

    const grantKey = randomUUID();
    const grant = await app.inject({ method: "POST", url: "/admin/coins/grant", headers: { "x-admin-token": adminToken },
      payload: { userId: player.id, amountUnits: 2000, reason: "integration test bootstrap", idempotencyKey: grantKey } });
    assert.equal(grant.statusCode, 200, grant.body);
    assert.equal(grant.json().balanceUnits, 2000);
    const grantReplay = await app.inject({ method: "POST", url: "/admin/coins/grant", headers: { "x-admin-token": adminToken },
      payload: { userId: player.id, amountUnits: 2000, reason: "integration test bootstrap", idempotencyKey: grantKey } });
    assert.equal(grantReplay.statusCode, 200);
    assert.equal(grantReplay.json().balanceUnits, 2000);

    const transferKey = randomUUID();
    const transferBody = { recipient: `coin-recipient-${suffix}@example.test`, amountUnits: 1000, idempotencyKey: transferKey };
    const transfer = await app.inject({ method: "POST", url: "/coins/transfer", headers: playerCookie, payload: transferBody });
    assert.equal(transfer.statusCode, 200, transfer.body);
    assert.equal(transfer.json().balanceUnits, 1000);
    const transferReplay = await app.inject({ method: "POST", url: "/coins/transfer", headers: playerCookie, payload: transferBody });
    assert.equal(transferReplay.statusCode, 200, transferReplay.body);
    assert.equal(transferReplay.json().transferId, transfer.json().transferId);
    const negativeDebit = await pool.connect();
    try {
      const transferId = randomUUID();
      await negativeDebit.query("BEGIN");
      await negativeDebit.query(`INSERT INTO coin_transfers(id,sender_id,recipient_id,amount,idempotency_key)
        VALUES($1,$2,$3,1001,$4)`, [transferId, player.id, recipient.id, randomUUID()]);
      await negativeDebit.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,transfer_id)
        VALUES($1,$2,-1001,'transfer_sent',$3),($4,$5,1001,'transfer_received',$3)`,
        [randomUUID(), player.id, transferId, randomUUID(), recipient.id]);
      await assert.rejects(negativeDebit.query("COMMIT"), /coin balance is outside the supported range/);
      await negativeDebit.query("ROLLBACK");
    } finally { negativeDebit.release(); }

    const reserve = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: installation.json().installation.id, minutes: 15 } });
    assert.equal(reserve.statusCode, 201, reserve.body);
    sessionId = reserve.json().session.id;
    const heldUnits = reserve.json().quote.amountCoinUnits as number;
    assert.equal(heldUnits, reserve.json().session.prepayAmountPaise);
    const paid = await app.inject({ method: "POST", url: `/sessions/${sessionId}/payment/coins`, headers: playerCookie, payload: {} });
    assert.equal(paid.statusCode, 200, paid.body);
    assert.equal(paid.json().session.status, "payment_confirmed");
    const replay = await app.inject({ method: "POST", url: `/sessions/${sessionId}/payment/coins`, headers: playerCookie, payload: {} });
    assert.equal(replay.statusCode, 200, replay.body);
    const insufficient = await app.inject({ method: "POST", url: "/coins/transfer", headers: playerCookie,
      payload: { recipient: recipient.id, amountUnits: 1001, idempotencyKey: randomUUID() } });
    assert.equal(insufficient.statusCode, 402);

    const service = new SessionService(config);
    for (const status of ["host_connected", "game_launched", "player_connected"] as const) await service.advance(sessionId, machineId, status);
    assert.equal((await service.get(sessionId))?.status, "player_connected");
    await assert.rejects(service.advance(sessionId, machineId, "active"), (error: any) => error.statusCode === 409);
    await assert.rejects(service.markPlaybackReady(sessionId, host.id), (error: any) => error.statusCode === 404);
    const ready = await service.markPlaybackReady(sessionId, player.id);
    assert.equal(ready.status, "active");
    const repeatedReady = await service.markPlaybackReady(sessionId, player.id);
    assert.equal(repeatedReady.activeAt, ready.activeAt);
    await pool.query("UPDATE sessions SET active_at=now()-interval '30 seconds' WHERE id=$1", [sessionId]);
    const ended = await service.end(sessionId, "player_end");
    assert.equal(ended.status, "settled");
    const chargedUnits = ended.chargeAmountPaise ?? 0;
    assert.ok(chargedUnits > 0 && chargedUnits < 100, `30 seconds should charge exact sub-coin usage, got ${chargedUnits}`);
    await service.settle(sessionId);
    const playerWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: playerCookie });
    const hostWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: hostCookie });
    const recipientWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: { cookie: (await app.inject({
      method: "POST", url: "/auth/login", payload: { email: `coin-recipient-${suffix}@example.test`, password: "coin-test-password-long" }
    })).headers["set-cookie"] as string } });
    assert.equal(playerWallet.json().balanceUnits, 1000 - chargedUnits);
    assert.equal(hostWallet.json().balanceUnits, chargedUnits);
    assert.equal(hostWallet.json().totalEarnedUnits, chargedUnits);
    assert.equal(recipientWallet.json().balanceUnits, 1000);
    const rows = await pool.query("SELECT user_id,kind,delta FROM coin_ledger WHERE session_id=$1 ORDER BY kind", [sessionId]);
    assert.deepEqual(rows.rows.map((row) => [row.kind, Number(row.delta)]), [
      ["session_earn", chargedUnits],
      ["session_refund", heldUnits - chargedUnits],
      ["session_spend", -heldUnits]
    ]);
    await assert.rejects(pool.query("UPDATE coin_ledger SET delta=delta WHERE session_id=$1", [sessionId]), /append only/);
    await assert.rejects(pool.query("DELETE FROM coin_ledger WHERE session_id=$1", [sessionId]), /append only/);
    const invalidCredit = await pool.connect();
    try {
      await invalidCredit.query("BEGIN");
      await invalidCredit.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,session_id)
        VALUES($1,$2,$3,'session_earn',$4)`, [randomUUID(), recipient.id, heldUnits + 1, sessionId]);
      await assert.rejects(invalidCredit.query("COMMIT"), /coin session credits exceed its reserved debit/);
      await invalidCredit.query("ROLLBACK");
    } finally { invalidCredit.release(); }
  } finally {
    // Coin rows are append only. The integration runner drops this entire isolated schema afterward.
    await app.close();
  }
});
