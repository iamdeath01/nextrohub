import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { STARTER_COIN_UNITS, validCoinUnits } from "./coins.js";

export type CoinIssuanceSource = "signup" | "operator";

export interface CoinIssuanceRequest {
  recipientId: string;
  units: number;
  reason: string;
  source: CoinIssuanceSource;
  idempotencyKey: string;
  actorTokenHash: string;
}

export interface CoinIssuanceResult {
  issuanceId: string;
  grantId: string;
  balanceCoinUnits: number;
  replayed: boolean;
}

/**
 * Issue an explicitly authorized coin allocation inside the caller's transaction.
 * The issuance, treasury credit, user grant, user ledger entry, and treasury debit
 * are all tied together by the immutable issuance id and idempotency key.
 */
export async function issueCoinAllocation(client: PoolClient, request: CoinIssuanceRequest): Promise<CoinIssuanceResult> {
  const { recipientId, units, reason, source, idempotencyKey, actorTokenHash } = request;
  if (!validCoinUnits(units)) throw new Error("Coin issuance units are outside the supported range");
  if (reason.trim().length < 8 || reason.length > 240) throw new Error("Coin issuance reason must contain 8 to 240 characters");
  if (idempotencyKey.length < 8 || idempotencyKey.length > 200) throw new Error("Coin issuance idempotency key must contain 8 to 200 characters");
  if (!/^[0-9a-f]{64}$/.test(actorTokenHash)) throw new Error("Coin issuance actor hash must be a SHA-256 hex digest");
  if (source === "signup" && (units !== STARTER_COIN_UNITS || idempotencyKey !== `signup-starter-v1:${recipientId}`)) {
    throw new Error("Signup issuance must use the fixed starter amount and per-user idempotency key");
  }

  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`coin-issuance:${idempotencyKey}`]);
  const existing = await client.query(`SELECT i.id AS issuance_id,i.recipient_id,i.units,i.reason,i.source,i.idempotency_key,
      g.id AS grant_id
    FROM coin_issuances i JOIN coin_grants g ON g.issuance_id=i.id
    WHERE i.idempotency_key=$1 FOR UPDATE OF i`, [idempotencyKey]);
  if (existing.rowCount) {
    const row = existing.rows[0];
    if (row.recipient_id !== recipientId || Number(row.units) !== units || row.reason !== reason || row.source !== source) {
      throw new Error("Coin issuance idempotency key was already used for another allocation");
    }
    const balance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [recipientId]);
    return { issuanceId: row.issuance_id as string, grantId: row.grant_id as string,
      balanceCoinUnits: Number(balance.rows[0].balance), replayed: true };
  }

  const treasuryAccount = await client.query("SELECT id FROM coin_treasury_accounts WHERE id=1 FOR UPDATE");
  if (!treasuryAccount.rowCount) throw new Error("Coin treasury account is missing");
  const recipient = await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [recipientId]);
  if (!recipient.rowCount) throw new Error("Coin issuance recipient does not exist");
  const balance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [recipientId]);
  const currentUnits = Number(balance.rows[0].balance);
  if (!Number.isSafeInteger(currentUnits) || currentUnits < 0 || currentUnits > Number.MAX_SAFE_INTEGER - units) {
    throw new Error("User balance cannot accept this coin issuance");
  }

  const issuanceId = randomUUID();
  const grantId = randomUUID();
  await client.query(`INSERT INTO coin_issuances(id,recipient_id,units,reason,source,idempotency_key)
    VALUES($1,$2,$3,$4,$5,$6)`, [issuanceId, recipientId, units, reason.trim(), source, idempotencyKey]);
  await client.query(`INSERT INTO coin_treasury_ledger(id,delta,kind,issuance_id,idempotency_key,actor_token_hash)
    VALUES($1,$2,'seed',$3,$4,$5)`, [randomUUID(), units, issuanceId, idempotencyKey, actorTokenHash]);
  await client.query(`INSERT INTO coin_grants(id,recipient_id,amount,reason,idempotency_key,actor_token_hash,source,issuance_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [grantId, recipientId, units, reason.trim(), randomUUID(), actorTokenHash, source, issuanceId]);
  await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,grant_id)
    VALUES($1,$2,$3,'promotional_grant',$4)`, [randomUUID(), recipientId, units, grantId]);
  await client.query(`INSERT INTO coin_treasury_ledger(id,delta,kind,grant_id,issuance_id,idempotency_key,actor_token_hash)
    VALUES($1,$2,'grant',$3,$4,$5,$6)`, [randomUUID(), -units, grantId, issuanceId, `grant:${grantId}`, actorTokenHash]);

  return { issuanceId, grantId, balanceCoinUnits: currentUnits + units, replayed: false };
}
