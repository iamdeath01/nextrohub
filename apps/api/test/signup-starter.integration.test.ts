import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { configFromEnv } from "../src/config.js";
import { assertIntegrationDatabaseIsolated, pool, transaction } from "../src/db.js";
import { issueCoinAllocation } from "../src/coin-issuance.js";
import { tokenHash } from "../src/security.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("signup issues one automatic 100-coin grant and coin issuance reconciliation stays exact", async () => {
  await assertIntegrationDatabaseIsolated();
  const adminToken = `signup-starter-test-${randomUUID()}`;
  const app = await buildServer(configFromEnv({ ...process.env, NODE_ENV: "test", ADMIN_TOKEN: adminToken }));
  const suffix = randomUUID().slice(0, 10);
  const userIds: string[] = [];
  try {
    const platform = await app.inject({ method: "GET", url: "/platform/config" });
    assert.equal(platform.statusCode, 200);
    assert.equal(platform.json().starterCoinUnits, 10_000);
    assert.equal(platform.json().starterInviteRequired, false);

    const email = `signup-starter-${suffix}@example.test`;
    const register = async (name: string, address = email) => app.inject({ method: "POST", url: "/auth/register", payload: {
      name, email: address, password: "signup-starter-test-password"
    } });
    const registered = await register("starter-player");
    assert.equal(registered.statusCode, 201, registered.body);
    const playerId = registered.json().user.id as string;
    userIds.push(playerId);
    const cookie = registered.headers["set-cookie"] as string;
    const wallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: { cookie } });
    assert.equal(wallet.statusCode, 200, wallet.body);
    assert.equal(wallet.json().balanceCoinUnits, 10_000);
    assert.equal(wallet.json().inviteClaim.starterCoinUnits, 10_000);
    assert.equal(wallet.json().inviteClaim.inviteRequired, false);

    const signupRows = await pool.query(`SELECT i.id AS issuance_id,i.recipient_id,i.units,i.reason,i.source,i.idempotency_key,
        g.id AS grant_id,g.amount,g.source AS grant_source,t_credit.delta AS credit_delta,
        t_credit.idempotency_key AS credit_key,t_debit.delta AS debit_delta,t_debit.issuance_id AS debit_issuance_id,
        l.delta AS ledger_delta,l.user_id AS ledger_user_id
      FROM coin_issuances i
      JOIN coin_grants g ON g.issuance_id=i.id
      JOIN coin_treasury_ledger t_credit ON t_credit.issuance_id=i.id AND t_credit.kind='seed'
      JOIN coin_treasury_ledger t_debit ON t_debit.grant_id=g.id AND t_debit.kind='grant'
      JOIN coin_ledger l ON l.grant_id=g.id AND l.kind='promotional_grant'
      WHERE i.recipient_id=$1`, [playerId]);
    assert.equal(signupRows.rowCount, 1);
    const issued = signupRows.rows[0];
    assert.equal(Number(issued.units), 10_000);
    assert.equal(Number(issued.amount), 10_000);
    assert.equal(Number(issued.credit_delta), 10_000);
    assert.equal(Number(issued.debit_delta), -10_000);
    assert.equal(Number(issued.ledger_delta), 10_000);
    assert.equal(issued.source, "signup");
    assert.equal(issued.grant_source, "signup");
    assert.equal(issued.reason, "Automatic signup starter coins");
    assert.equal(issued.idempotency_key, `signup-starter-v1:${playerId}`);
    assert.equal(issued.credit_key, issued.idempotency_key);
    assert.equal(issued.debit_issuance_id, issued.issuance_id);
    assert.equal(issued.ledger_user_id, playerId);

    const duplicate = await register("duplicate-player");
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    const duplicateCount = await pool.query(`SELECT count(*)::integer AS count FROM coin_issuances i
      JOIN users u ON u.id=i.recipient_id WHERE u.email=$1`, [email]);
    assert.equal(duplicateCount.rows[0].count, 1, "duplicate email registration cannot create a second issuance");

    const login = await app.inject({ method: "POST", url: "/auth/login", payload: {
      email, password: "signup-starter-test-password"
    } });
    assert.equal(login.statusCode, 200, login.body);
    const loginWallet = await app.inject({ method: "GET", url: "/coins/wallet", headers: { cookie: login.headers["set-cookie"] as string } });
    assert.equal(loginWallet.json().balanceCoinUnits, 10_000);
    assert.equal((await pool.query("SELECT count(*)::integer AS count FROM coin_issuances WHERE recipient_id=$1", [playerId])).rows[0].count, 1,
      "login does not issue starter coins again");

    const racingEmail = `signup-race-${suffix}@example.test`;
    const race = await Promise.all([register("race-a", racingEmail), register("race-b", racingEmail)]);
    assert.deepEqual(race.map((response) => response.statusCode).sort(), [201, 409]);
    const racingUser = await pool.query(`SELECT u.id FROM users u WHERE u.email=$1`, [racingEmail]);
    assert.equal(racingUser.rowCount, 1);
    userIds.push(racingUser.rows[0].id as string);
    const raceIssuances = await pool.query("SELECT count(*)::integer AS count,sum(units)::bigint AS units FROM coin_issuances WHERE recipient_id=$1", [racingUser.rows[0].id]);
    assert.equal(raceIssuances.rows[0].count, 1);
    assert.equal(Number(raceIssuances.rows[0].units), 10_000);
    const successfulRace = race.find((response) => response.statusCode === 201)!;
    const raceWallet = await app.inject({ method: "GET", url: "/coins/wallet",
      headers: { cookie: successfulRace.headers["set-cookie"] as string } });
    assert.equal(raceWallet.json().balanceCoinUnits, 10_000);

    const operatorRecipientId = randomUUID();
    await pool.query("INSERT INTO users(id,name,email,password_hash) VALUES($1,'Operator issuance test',$2,'fixture-only')",
      [operatorRecipientId, `operator-issuance-${suffix}@example.test`]);
    const operatorRequest = {
      recipientId: operatorRecipientId,
      units: 999_900,
      reason: "Approved owner allocation test",
      source: "operator" as const,
      idempotencyKey: `approved-owner-test-v1:${operatorRecipientId}`,
      actorTokenHash: tokenHash(`operator-issuance-test:${suffix}`)
    };
    const operatorIssue = await transaction((client) => issueCoinAllocation(client, operatorRequest));
    assert.equal(operatorIssue.balanceCoinUnits, 999_900);
    assert.equal(operatorIssue.replayed, false);
    const operatorReplay = await transaction((client) => issueCoinAllocation(client, operatorRequest));
    assert.equal(operatorReplay.issuanceId, operatorIssue.issuanceId);
    assert.equal(operatorReplay.grantId, operatorIssue.grantId);
    assert.equal(operatorReplay.balanceCoinUnits, 999_900);
    assert.equal(operatorReplay.replayed, true);
    const operatorCount = await pool.query("SELECT count(*)::integer AS count FROM coin_issuances WHERE idempotency_key=$1", [operatorRequest.idempotencyKey]);
    assert.equal(operatorCount.rows[0].count, 1, "operator helper replays the exact issuance without duplicating it");
    const operatorRecord = await pool.query("SELECT units,source FROM coin_issuances WHERE id=$1", [operatorIssue.issuanceId]);
    assert.equal(Number(operatorRecord.rows[0].units), 999_900);
    assert.equal(operatorRecord.rows[0].source, "operator");

    await assert.rejects(pool.query("UPDATE coin_issuances SET reason=reason WHERE id=$1", [operatorIssue.issuanceId]), /append only/);
    await assert.rejects(pool.query("DELETE FROM coin_issuances WHERE id=$1", [operatorIssue.issuanceId]), /append only/);

    const reconciliation = await app.inject({ method: "GET", url: "/admin/coins/reconciliation", headers: { "x-admin-token": adminToken } });
    assert.equal(reconciliation.statusCode, 200, reconciliation.body);
    assert.equal(reconciliation.json().pilotSeedCoinUnits, 300_000);
    const allIssuances = await pool.query("SELECT coalesce(sum(units),0)::bigint AS units FROM coin_issuances");
    assert.equal(reconciliation.json().issuedCoinUnits, Number(allIssuances.rows[0].units));
    assert.equal(reconciliation.json().seedCoinUnits, reconciliation.json().pilotSeedCoinUnits + reconciliation.json().issuedCoinUnits);
    assert.equal(reconciliation.json().reconciles, true);
  } finally {
    if (userIds.length) await pool.query("DELETE FROM auth_sessions WHERE user_id=ANY($1::uuid[])", [userIds]);
    await app.close();
  }
});
