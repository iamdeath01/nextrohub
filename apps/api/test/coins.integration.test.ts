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
    const config = configFromEnv({ ...process.env, NODE_ENV: "test", MOCK_PAYMENTS: "true", FREE_PLAY_ENABLED: "false", ADMIN_TOKEN: adminToken });
    const app = await buildServer(config);
  const suffix = randomUUID().slice(0, 8);
  const users: string[] = [];
  let machineId = "", gameId = "", personalGameId = "", sessionId = "";
  try {
    const databaseRoles = await pool.query("SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])", [["anon", "authenticated"]]);
    const apiSchema = (await pool.query("SELECT current_schema() AS schema")).rows[0].schema as string;
    const issuanceRls = await pool.query("SELECT relrowsecurity FROM pg_class WHERE oid='coin_issuances'::regclass");
    assert.equal(issuanceRls.rows[0].relrowsecurity, true, "coin issuance audit rows have row-level security enabled");
    const rlsCanary = randomUUID();
    await pool.query("INSERT INTO users(id,name,email,password_hash) VALUES($1,'API boundary canary',$2,'not-a-login-hash')",
      [rlsCanary, `api-boundary-${rlsCanary}@example.test`]);
    for (const { rolname } of databaseRoles.rows) {
      const client = await pool.connect();
      try {
        await client.query(`SET ROLE ${rolname}`);
        const role = await client.query("SELECT current_user AS name");
        assert.equal(role.rows[0].name, rolname);
        for (const table of ["users", "sessions", "coin_ledger", "coin_issuances"]) {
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
    const recipientCookie = { cookie: recipient.cookie };
    const emptyWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: playerCookie });
    assert.equal(emptyWallet.json().balanceCoinUnits, 10_000, "every new account receives the fixed signup starter balance");
    assert.equal(emptyWallet.json().inviteClaim.inviteRequired, false);
    assert.equal(emptyWallet.json().inviteClaim.starterCoinUnits, 10_000);
    const policy = await app.inject({ method: "GET", url: "/platform/config" });
    assert.equal(policy.json().coinPricingMode, "fixed_per_session");
    assert.equal(policy.json().sessionPriceCoinUnits, 500);
    assert.equal(policy.json().hostShareBasisPoints, 10_000);
    assert.equal(policy.json().platformFeeBasisPoints, 0);
    const machine = await app.inject({ method: "POST", url: "/host/machines", headers: hostCookie,
      payload: { name: "Coin test PC", gpu: "NVIDIA RTX 4060", basePricePerHourPaise: 2500 } });
    assert.equal(machine.statusCode, 201, machine.body);
    machineId = machine.json().machine.id;
    const agent = { authorization: `Bearer ${machine.json().agentToken}` };
    const personal = await app.inject({ method: "POST", url: `/host/machines/${machineId}/personal-games`, headers: agent,
      payload: { title: `Owner game ${suffix}`, type: "executable", offlinePlayable: true } });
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
      payload: { title: `Owner game ${suffix}`, type: "executable", offlinePlayable: true } });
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
    await pool.query("INSERT INTO games(id,title,rights_status,rights_evidence_url,cleared_at,gameplay_mode) VALUES($1,$2,'cleared','coin-integration-test',now(),'offline')", [gameId, `Coin test ${suffix}`]);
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

    const inviteKey = randomUUID();
    const invitation = await app.inject({ method: "POST", url: "/admin/coin-invites", headers: { "x-admin-token": adminToken },
      payload: { email: `coin-player-${suffix}@example.test`, reason: "verified pilot participant", idempotencyKey: inviteKey } });
    assert.equal(invitation.statusCode, 200, invitation.body);
    assert.equal(invitation.json().amountCoinUnits, 3000);
    assert.match(invitation.json().inviteUrl, /#invite=/);
    const invitationReplay = await app.inject({ method: "POST", url: "/admin/coin-invites", headers: { "x-admin-token": adminToken },
      payload: { email: `coin-player-${suffix}@example.test`, reason: "verified pilot participant", idempotencyKey: inviteKey } });
    assert.equal(invitationReplay.statusCode, 200);
    assert.equal(invitationReplay.json().inviteId, invitation.json().inviteId);
    assert.equal(invitationReplay.json().inviteCode, null, "idempotent invitation replay never reveals a prior code");
    const mismatchedInvite = await app.inject({ method: "POST", url: "/admin/coin-invites", headers: { "x-admin-token": adminToken },
      payload: { email: `coin-recipient-${suffix}@example.test`, reason: "verified pilot participant", idempotencyKey: randomUUID() } });
    assert.equal(mismatchedInvite.statusCode, 200);
    const wrongEmailClaim = await app.inject({ method: "POST", url: "/coins/invites/redeem", headers: playerCookie,
      payload: { code: mismatchedInvite.json().inviteCode } });
    assert.equal(wrongEmailClaim.statusCode, 403, "starter code is bound to the invited email");
    const claimPayload = { code: invitation.json().inviteCode as string };
    const claims = await Promise.all([0, 1].map(() => app.inject({ method: "POST", url: "/coins/invites/redeem",
      headers: playerCookie, payload: claimPayload })));
    for (const claim of claims) assert.equal(claim.statusCode, 200, claim.body);
    assert.equal(claims[0].json().grantId, claims[1].json().grantId, "racing retries resolve to one grant");
    assert.equal((await app.inject({ method: "GET", url: "/coins/wallet", headers: playerCookie })).json().balanceCoinUnits, 13_000);

    const transferKey = randomUUID();
    const transferBody = { recipient: `coin-recipient-${suffix}@example.test`, amountCoinUnits: 1000, idempotencyKey: transferKey };
    const transfer = await app.inject({ method: "POST", url: "/coins/transfer", headers: playerCookie, payload: transferBody });
    assert.equal(transfer.statusCode, 200, transfer.body);
    assert.equal(transfer.json().balanceCoinUnits, 12_000);
    const transferReplay = await app.inject({ method: "POST", url: "/coins/transfer", headers: playerCookie, payload: transferBody });
    assert.equal(transferReplay.statusCode, 200, transferReplay.body);
    assert.equal(transferReplay.json().transferId, transfer.json().transferId);
    const negativeDebit = await pool.connect();
    try {
      const transferId = randomUUID();
      await negativeDebit.query("BEGIN");
      await negativeDebit.query(`INSERT INTO coin_transfers(id,sender_id,recipient_id,amount,idempotency_key)
        VALUES($1,$2,$3,12001,$4)`, [transferId, player.id, recipient.id, randomUUID()]);
      await negativeDebit.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,transfer_id)
        VALUES($1,$2,-12001,'transfer_sent',$3),($4,$5,12001,'transfer_received',$3)`,
        [randomUUID(), player.id, transferId, randomUUID(), recipient.id]);
      await assert.rejects(negativeDebit.query("COMMIT"), /coin balance is outside the supported range/);
      await negativeDebit.query("ROLLBACK");
    } finally { negativeDebit.release(); }

    const reserve = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: installation.json().installation.id, minutes: 15 } });
    assert.equal(reserve.statusCode, 201, reserve.body);
    sessionId = reserve.json().session.id;
    const heldUnits = reserve.json().quote.amountCoinUnits as number;
    assert.equal(heldUnits, 500);
    assert.equal(reserve.json().quote.coinPricingMode, "fixed_per_session");
    assert.equal(reserve.json().quote.sessionPriceCoinUnits, 500);
    assert.equal(reserve.json().session.sessionPriceCoinUnits, 500);
    assert.equal(reserve.json().session.coinPricingMode, "fixed_per_session");
    assert.equal(heldUnits, reserve.json().session.prepayCoinUnits);
    assert.equal(reserve.json().quote.hardwareBaseCoinUnitsPerHour, 0);
    assert.equal(reserve.json().quote.currency, "COIN");
    const paid = await app.inject({ method: "POST", url: `/sessions/${sessionId}/payment/coins`, headers: playerCookie, payload: {} });
    assert.equal(paid.statusCode, 200, paid.body);
    assert.equal(paid.json().session.status, "payment_confirmed");
    assert.equal((await app.inject({ method: "GET", url: "/coins/wallet", headers: playerCookie })).json().balanceCoinUnits, 11_500,
      "the fixed 500-unit quote is held as soon as coin payment is confirmed");
    const activePaidCatalog = await app.inject({ method: "GET", url: "/games" });
    const activePaidGame = activePaidCatalog.json().games.find((item: any) => item.id === gameId);
    assert.equal(activePaidGame.demandReservations15m, 1, "an active paid coin reservation counts as demand");
    const replay = await app.inject({ method: "POST", url: `/sessions/${sessionId}/payment/coins`, headers: playerCookie, payload: {} });
    assert.equal(replay.statusCode, 200, replay.body);
    const insufficient = await app.inject({ method: "POST", url: "/coins/transfer", headers: playerCookie,
      payload: { recipient: recipient.id, amountCoinUnits: 12_001, idempotencyKey: randomUUID() } });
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
    const chargedUnits = ended.chargeCoinUnits ?? 0;
    assert.equal(chargedUnits, 500, "confirmed playback charges the fixed session price regardless of elapsed seconds");
    assert.equal(ended.refundCoinUnits, 0);
    assert.equal(ended.hostEarningsCoinUnits, 500);
    await service.settle(sessionId);
    const playerWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: playerCookie });
    const hostWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: hostCookie });
    const recipientWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: recipientCookie });
    const hostShare = 500;
    assert.equal(playerWallet.json().balanceCoinUnits, 11_500);
    assert.equal(hostWallet.json().balanceCoinUnits, 10_500);
    assert.equal(hostWallet.json().earnedCoinUnits, hostShare);
    assert.equal(recipientWallet.json().balanceCoinUnits, 11_000);
    const rows = await pool.query("SELECT user_id,kind,delta FROM coin_ledger WHERE session_id=$1 ORDER BY kind", [sessionId]);
    assert.deepEqual(rows.rows.map((row) => [row.kind, Number(row.delta)]), [
      ["session_earn", 500], ["session_spend", -500]
    ]);
    await service.settle(sessionId);
    const settlementCounts = await pool.query(`SELECT kind,count(*)::integer AS count FROM coin_ledger
      WHERE session_id=$1 GROUP BY kind ORDER BY kind`, [sessionId]);
    assert.deepEqual(settlementCounts.rows.map((row) => [row.kind, row.count]), [
      ["session_earn", 1], ["session_spend", 1]
    ], "repeated settlement does not duplicate the hold or host earning");
    await assert.rejects(pool.query("UPDATE coin_ledger SET delta=delta WHERE session_id=$1", [sessionId]), /append only/);
    await assert.rejects(pool.query("DELETE FROM coin_ledger WHERE session_id=$1", [sessionId]), /append only/);
    const feeRow = await pool.query("SELECT delta FROM coin_treasury_ledger WHERE session_id=$1 AND kind='session_fee'", [sessionId]);
    assert.equal(feeRow.rowCount, 0, "the host receives the full 5-coin session price with no platform fee");
    const firstReconciliation = await app.inject({ method: "GET", url: "/admin/coins/reconciliation", headers: { "x-admin-token": adminToken } });
    assert.equal(firstReconciliation.statusCode, 200, firstReconciliation.body);
    const issuanceTotals = await pool.query("SELECT coalesce(sum(units),0)::bigint AS units FROM coin_issuances");
    assert.equal(firstReconciliation.json().pilotSeedCoinUnits, 300_000);
    assert.equal(firstReconciliation.json().issuedCoinUnits, Number(issuanceTotals.rows[0].units));
    assert.equal(firstReconciliation.json().seedCoinUnits, 300_000 + Number(issuanceTotals.rows[0].units));
    assert.equal(firstReconciliation.json().reconciles, true);
    const invalidCredit = await pool.connect();
    try {
      await invalidCredit.query("BEGIN");
      await invalidCredit.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,session_id)
        VALUES($1,$2,$3,'session_earn',$4)`, [randomUUID(), recipient.id, heldUnits + 1, sessionId]);
      await assert.rejects(invalidCredit.query("COMMIT"), /coin session credits exceed its reserved debit/);
      await invalidCredit.query("ROLLBACK");
    } finally { invalidCredit.release(); }

    const playerBeforeStartupFault = playerWallet.json().balanceCoinUnits as number;
    const treasuryBeforeStartupFault = firstReconciliation.json().treasuryBalanceCoinUnits as number;
    const unusedReserve = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: installation.json().installation.id, minutes: 15 } });
    assert.equal(unusedReserve.statusCode, 201, unusedReserve.body);
    const unusedId = unusedReserve.json().session.id as string;
    const unusedHeld = unusedReserve.json().quote.amountCoinUnits as number;
    const unusedPaid = await app.inject({ method: "POST", url: `/sessions/${unusedId}/payment/coins`, headers: playerCookie, payload: {} });
    assert.equal(unusedPaid.statusCode, 200, unusedPaid.body);
    const startupDeadline = await pool.query("SELECT startup_expires_at > now()+interval '230 seconds' AS at_least_230s FROM sessions WHERE id=$1", [unusedId]);
    assert.equal(startupDeadline.rows[0].at_least_230s, true, "startup grace is four minutes from payment");
    const startupFault = await service.end(unusedId, "startup_timeout");
    assert.equal(startupFault.status, "settled");
    assert.equal(startupFault.chargeCoinUnits, 0);
    assert.equal(startupFault.refundCoinUnits, unusedHeld);
    assert.equal(unusedHeld, 500);
    await service.settle(unusedId);
    await service.settle(unusedId);
    const afterStartupRefund = await app.inject({ method: "GET", url: "/coins/wallet", headers: playerCookie });
    assert.equal(afterStartupRefund.json().balanceCoinUnits, playerBeforeStartupFault);
    const noHostEarning = await pool.query("SELECT id FROM coin_ledger WHERE session_id=$1 AND kind='session_earn'", [unusedId]);
    const noTreasuryFee = await pool.query("SELECT id FROM coin_treasury_ledger WHERE session_id=$1 AND kind='session_fee'", [unusedId]);
    assert.equal(noHostEarning.rowCount, 0);
    assert.equal(noTreasuryFee.rowCount, 0);
    const startupLedgerCounts = await pool.query(`SELECT kind,count(*)::integer AS count FROM coin_ledger
      WHERE session_id=$1 GROUP BY kind ORDER BY kind`, [unusedId]);
    assert.deepEqual(startupLedgerCounts.rows.map((row) => [row.kind, row.count]), [
      ["session_refund", 1], ["session_spend", 1]
    ], "no-playback refunds remain idempotent across settlement retries");
    const afterRefundReconciliation = await app.inject({ method: "GET", url: "/admin/coins/reconciliation", headers: { "x-admin-token": adminToken } });
    assert.equal(afterRefundReconciliation.json().treasuryBalanceCoinUnits, treasuryBeforeStartupFault);
    assert.equal(afterRefundReconciliation.json().reconciles, true);

    // A paid reservation that is canceled before playback is fully refunded and
    // must not be counted as market demand. The earlier 30-second charged session
    // remains the one positive-demand event for this game.
    for (let attempt = 0; attempt < 2; attempt++) {
      const noPlayReserve = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
        payload: { installationId: installation.json().installation.id, minutes: 15 } });
      assert.equal(noPlayReserve.statusCode, 201, noPlayReserve.body);
      assert.equal(noPlayReserve.json().quote.demandReservations15m, 1,
        "fully refunded startup failures do not inflate demand");
      const noPlayId = noPlayReserve.json().session.id as string;
      const noPlayHeld = noPlayReserve.json().quote.amountCoinUnits as number;
      const noPlayPayment = await app.inject({ method: "POST", url: `/sessions/${noPlayId}/payment/coins`, headers: playerCookie, payload: {} });
      assert.equal(noPlayPayment.statusCode, 200, noPlayPayment.body);
      const noPlayEnd = await app.inject({ method: "POST", url: `/sessions/${noPlayId}/end`, headers: playerCookie, payload: {} });
      assert.equal(noPlayEnd.statusCode, 200, noPlayEnd.body);
      assert.equal(noPlayEnd.json().session.status, "settled");
      assert.equal(noPlayEnd.json().session.chargeCoinUnits, 0);
      assert.equal(noPlayEnd.json().session.refundCoinUnits, noPlayHeld);
    }

    const publicDemand = await app.inject({ method: "GET", url: "/games" });
    const publicDemandGame = publicDemand.json().games.find((game: any) => game.id === gameId);
    assert.equal(publicDemandGame.demandReservations15m, 1);
    assert.equal(publicDemandGame.demandMultiplierBps, 10_000,
      "one paid booking matched by one ready PC does not create a scarcity surcharge");
    const hostDemand = await app.inject({ method: "GET", url: `/games/${gameId}/hosts` });
    const hostDemandRow = hostDemand.json().hosts.find((host: any) => host.machineId === machineId);
    assert.equal(hostDemandRow.demandReservations15m, 1);
    assert.equal(hostDemandRow.demandMultiplierBps, 10_000);
    const hostMachines = await app.inject({ method: "GET", url: "/host/machines", headers: hostCookie });
    const demandMachine = hostMachines.json().machines.find((item: any) => item.id === machineId);
    assert.equal(demandMachine.potentialHostEarningsCoinUnitsPerSession, 500);

    // A failed row must be excluded even if it carries a positive historical
    // charge; this is a guarded fixture mutation of the successful row above.
    await pool.query("UPDATE sessions SET status='failed' WHERE id=$1", [sessionId]);
    const failedCatalog = await app.inject({ method: "GET", url: "/games" });
    const failedCatalogGame = failedCatalog.json().games.find((item: any) => item.id === gameId);
    assert.equal(failedCatalogGame.demandReservations15m, 0);
    assert.equal(failedCatalogGame.demandMultiplierBps, 10_000);
    const failedHosts = await app.inject({ method: "GET", url: `/games/${gameId}/hosts` });
    const failedHost = failedHosts.json().hosts.find((item: any) => item.machineId === machineId);
    assert.equal(failedHost.demandReservations15m, 0);
    assert.equal(failedHost.demandMultiplierBps, 10_000);
    const failedMachineList = await app.inject({ method: "GET", url: "/host/machines", headers: hostCookie });
    const failedMachine = failedMachineList.json().machines.find((item: any) => item.id === machineId);
    assert.equal(failedMachine.potentialHostEarningsCoinUnitsPerSession, 500);
    const failedDemandProbe = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: installation.json().installation.id, minutes: 15 } });
    assert.equal(failedDemandProbe.statusCode, 201, failedDemandProbe.body);
    assert.equal(failedDemandProbe.json().quote.demandReservations15m, 0);
    assert.equal(failedDemandProbe.json().quote.demandMultiplierBps, 10_000);
    assert.equal((await app.inject({ method: "POST", url: `/sessions/${failedDemandProbe.json().session.id}/end`, headers: playerCookie, payload: {} })).statusCode, 200);
    await pool.query("UPDATE sessions SET status='settled' WHERE id=$1", [sessionId]);

    const demandProbe = await app.inject({ method: "POST", url: "/sessions/reserve", headers: playerCookie,
      payload: { installationId: installation.json().installation.id, minutes: 15 } });
    assert.equal(demandProbe.statusCode, 201, demandProbe.body);
    assert.equal(demandProbe.json().quote.demandReservations15m, 1);
    assert.equal(demandProbe.json().quote.demandMultiplierBps, 10_000);
    assert.equal((await app.inject({ method: "POST", url: `/sessions/${demandProbe.json().session.id}/end`, headers: playerCookie, payload: {} })).statusCode, 200);

    const emptyPoolGrant = await app.inject({ method: "POST", url: "/admin/coins/grant", headers: { "x-admin-token": adminToken },
      payload: { userId: recipient.id, amountCoinUnits: treasuryBeforeStartupFault,
        reason: "deplete treasury integration pool", idempotencyKey: randomUUID() } });
    assert.equal(emptyPoolGrant.statusCode, 200, emptyPoolGrant.body);
    assert.equal(emptyPoolGrant.json().treasuryBalanceCoinUnits, 0);
    const exhaustedInvite = await app.inject({ method: "POST", url: "/admin/coin-invites", headers: { "x-admin-token": adminToken },
      payload: { email: `coin-host-${suffix}@example.test`, reason: "verified pilot participant", idempotencyKey: randomUUID() } });
    assert.equal(exhaustedInvite.statusCode, 200);
    const exhaustedClaim = await app.inject({ method: "POST", url: "/coins/invites/redeem", headers: hostCookie,
      payload: { code: exhaustedInvite.json().inviteCode } });
    assert.equal(exhaustedClaim.statusCode, 409);
    assert.match(exhaustedClaim.json().error, /pool is depleted/);
    const zeroPoolGrant = await app.inject({ method: "POST", url: "/admin/coins/grant", headers: { "x-admin-token": adminToken },
      payload: { userId: host.id, amountCoinUnits: 1, reason: "verify depleted treasury", idempotencyKey: randomUUID() } });
    assert.equal(zeroPoolGrant.statusCode, 409);
    const finalReconciliation = await app.inject({ method: "GET", url: "/admin/coins/reconciliation", headers: { "x-admin-token": adminToken } });
    assert.equal(finalReconciliation.json().treasuryBalanceCoinUnits, 0);
    assert.equal(finalReconciliation.json().totalSupplyCoinUnits, firstReconciliation.json().seedCoinUnits);
    assert.equal(finalReconciliation.json().reconciles, true);
  } finally {
    // Coin rows are append only. The integration runner drops this entire isolated schema afterward.
    await app.close();
  }
});
