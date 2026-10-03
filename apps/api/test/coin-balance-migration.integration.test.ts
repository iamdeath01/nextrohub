import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { assertIntegrationDatabaseIsolated, pool } from "../src/db.js";
import { issueCoinAllocation } from "../src/coin-issuance.js";
import { tokenHash } from "../src/security.js";

const integration = process.env.P2PLAY_INTEGRATION_DB === "1" ? test : test.skip;

integration("existing-account coin migration tops up balances once and preserves balances above the target", async () => {
  await assertIntegrationDatabaseIsolated();
  const suffix = randomUUID();
  const ordinaryId = randomUUID();
  const transferRecipientId = randomUUID();
  const ownerId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO users(id,name,email,password_hash) VALUES($1,'Legacy floor fixture',$2,'fixture-only')",
      [ordinaryId, `coin-floor-${suffix}@example.test`]);
    const existingOwner = await client.query("SELECT id FROM users WHERE lower(email)='upgratesleet704@gmail.com'");
    if (existingOwner.rowCount) {
      await client.query("UPDATE users SET email=$2 WHERE id=$1", [existingOwner.rows[0].id, `coin-owner-renamed-${suffix}@example.test`]);
    }
    await client.query("INSERT INTO users(id,name,email,password_hash) VALUES($1,'Launch owner fixture','upgratesleet704@gmail.com','fixture-only')",
      [ownerId]);
    await client.query("INSERT INTO users(id,name,email,password_hash) VALUES($1,'Transfer recipient fixture',$2,'fixture-only')",
      [transferRecipientId, `coin-transfer-recipient-${suffix}@example.test`]);
    const actorTokenHash = tokenHash(`coin-floor-migration-test:${suffix}`);
    await issueCoinAllocation(client, {
      recipientId: ownerId, units: 2_500, reason: "Pre-migration owner test balance", source: "operator",
      idempotencyKey: `coin-floor-owner-before:${ownerId}`, actorTokenHash
    });
    await issueCoinAllocation(client, {
      recipientId: transferRecipientId, units: 10_000, reason: "Pre-migration recipient test balance", source: "operator",
      idempotencyKey: `coin-floor-recipient-before:${transferRecipientId}`, actorTokenHash
    });

    const migration = await readFile(new URL("../migrations/017_existing_account_coin_balances.sql", import.meta.url), "utf8");
    const sourceLoop = "FOR recipient IN SELECT id,email FROM users ORDER BY id FOR UPDATE LOOP";
    assert.ok(migration.includes(sourceLoop), "migration retains a single auditable account iteration");
    const scopedMigration = migration.replace(sourceLoop,
      `FOR recipient IN SELECT id,email FROM users WHERE id IN ('${ordinaryId}'::uuid,'${ownerId}'::uuid) ORDER BY id FOR UPDATE LOOP`);
    await client.query(scopedMigration);

    const firstBalances = await client.query(`SELECT user_id,coalesce(sum(delta),0)::bigint AS balance
      FROM coin_ledger WHERE user_id=ANY($1::uuid[]) GROUP BY user_id`, [[ordinaryId, ownerId]]);
    const firstBalanceByUser = new Map(firstBalances.rows.map((row) => [row.user_id as string, Number(row.balance)]));
    assert.equal(firstBalanceByUser.get(ordinaryId), 10_000, "legacy accounts below the floor receive exactly enough to reach 100 coins");
    assert.equal(firstBalanceByUser.get(ownerId), 999_900, "the named owner is topped up to 9,999 coins");
    const ownerIssuance = await client.query("SELECT units FROM coin_issuances WHERE recipient_id=$1 AND idempotency_key=$2",
      [ownerId, `launch-balance-v1:${ownerId}`]);
    assert.equal(Number(ownerIssuance.rows[0].units), 997_400, "owner receives only the difference from the preexisting balance");

    await issueCoinAllocation(client, {
      recipientId: ownerId, units: 100, reason: "Post-target owner test earning", source: "operator",
      idempotencyKey: `coin-floor-owner-extra:${ownerId}`, actorTokenHash
    });
    const transferId = randomUUID();
    await client.query("INSERT INTO coin_transfers(id,sender_id,recipient_id,amount,idempotency_key) VALUES($1,$2,$3,6000,$4)",
      [transferId, ordinaryId, transferRecipientId, randomUUID()]);
    await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,transfer_id) VALUES
      ($1,$2,-6000,'transfer_sent',$5),($3,$4,6000,'transfer_received',$5)`,
      [randomUUID(), ordinaryId, randomUUID(), transferRecipientId, transferId]);

    await client.query(scopedMigration);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");

    const balances = await client.query(`SELECT user_id,coalesce(sum(delta),0)::bigint AS balance
      FROM coin_ledger WHERE user_id=ANY($1::uuid[]) GROUP BY user_id`, [[ordinaryId, ownerId, transferRecipientId]]);
    const balanceByUser = new Map(balances.rows.map((row) => [row.user_id as string, Number(row.balance)]));
    assert.equal(balanceByUser.get(ordinaryId), 4_000, "replaying the one-time migration does not refill a spent account");
    assert.equal(balanceByUser.get(ownerId), 1_000_000, "owner balance already above 9,999 coins is preserved");
    assert.equal(balanceByUser.get(transferRecipientId), 16_000);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
