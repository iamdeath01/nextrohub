import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, transaction } from "./db.js";
import { canAdvance, isHostFault, isStaleProgress, type SessionStatus } from "./lifecycle.js";
import { prepaidAmountPaise, pricePerHourPaise, settleUsagePaise, usageChargePaise } from "./pricing.js";
import { Razorpay, paymentConfirmationDecision } from "./payments.js";
import { reservationBlock } from "./reservations.js";
import { paiseToCoinUnits, validCoinUnits } from "./coins.js";
import type { Config } from "./config.js";

export class AppError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export interface PublicSession {
  id: string; playerId: string; machineId: string; installationId: string; gameId: string;
  gameTitle: string; machineName: string; status: SessionStatus; reservedMinutes: number; isDemoFree: boolean;
  personalOnly: boolean;
  paymentMode: string | null;
  playbackReadyAt: string | null;
  ratePerHourPaise: number; prepayAmountPaise: number; chargeAmountPaise: number | null;
  rateCoinUnitsPerHour: number; prepayCoinUnits: number; chargeCoinUnits: number | null;
  coinScale: number;
  refundAmountPaise: number | null; hostEarningsPaise: number | null;
  activeAt: string | null; endedAt: string | null; endReason: string | null;
  startedAt: string | null; amountPaise: number | null; durationSeconds: number | null;
  pricePerHourPaise: number; reason: string | null;
  settlementStatus: string; createdAt: string;
}

export function publicSession(row: Record<string, any>): PublicSession {
  return {
    id: row.id, playerId: row.player_id, machineId: row.machine_id,
    installationId: row.installation_id, gameId: row.game_id,
    gameTitle: row.game_title, machineName: row.machine_name, isDemoFree: row.is_demo_free,
    personalOnly: Boolean(row.personal_only),
    paymentMode: row.payment_provider ?? null,
    playbackReadyAt: row.player_playback_ready_at?.toISOString() ?? null,
    status: row.status, reservedMinutes: row.reserved_minutes,
    ratePerHourPaise: row.rate_per_hour_paise, prepayAmountPaise: row.prepay_amount_paise,
    rateCoinUnitsPerHour: paiseToCoinUnits(row.rate_per_hour_paise),
    prepayCoinUnits: paiseToCoinUnits(row.prepay_amount_paise),
    chargeCoinUnits: row.charge_amount_paise === null ? null : paiseToCoinUnits(row.charge_amount_paise),
    coinScale: 100,
    chargeAmountPaise: row.charge_amount_paise, refundAmountPaise: row.refund_amount_paise,
    hostEarningsPaise: row.host_earnings_paise,
    activeAt: row.active_at?.toISOString() ?? null, endedAt: row.ended_at?.toISOString() ?? null,
    startedAt: row.active_at?.toISOString() ?? null, amountPaise: row.charge_amount_paise,
    durationSeconds: row.active_at && row.ended_at ? Math.max(0, Math.round((new Date(row.ended_at).getTime() - new Date(row.active_at).getTime()) / 1000)) : null,
    pricePerHourPaise: row.rate_per_hour_paise, reason: row.end_reason,
    endReason: row.end_reason, settlementStatus: row.settlement_status,
    createdAt: row.created_at.toISOString()
  };
}

export const SESSION_SELECT = `SELECT s.*, g.title AS game_title, g.is_demo_free, g.personal_only, m.name AS machine_name
    ,(SELECT provider FROM payment_orders po WHERE po.session_id=s.id) AS payment_provider
  FROM sessions s JOIN games g ON g.id=s.game_id JOIN machines m ON m.id=s.machine_id`;

export class SessionService {
  readonly razorpay: Razorpay;
  private readonly settling = new Set<string>();
  onChanged: (session: PublicSession) => void = () => {};
  onStart: (session: PublicSession) => void = () => {};

  constructor(readonly config: Config) { this.razorpay = new Razorpay(config); }

  async get(sessionId: string): Promise<PublicSession | null> {
    const result = await pool.query(`${SESSION_SELECT} WHERE s.id=$1`, [sessionId]);
    return result.rows[0] ? publicSession(result.rows[0]) : null;
  }

  async reserve(playerId: string, installationId: string, minutes: number): Promise<{ session: PublicSession; quote: { amountPaise: number; pricePerHourPaise: number; basePricePerHourPaise: number; surgePaise: number; minutes: number; amountCoinUnits: number; rateCoinUnitsPerHour: number; coinScale: number } }> {
    if (![15, 30, 60].includes(minutes)) throw new AppError(400, "Choose 15, 30, or 60 minutes");
    const sessionId = randomUUID();
    const base = await transaction(async (client) => {
      await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [playerId]);
      const playerLive = await client.query(`SELECT id FROM sessions WHERE player_id=$1
        AND status IN ('reserved','payment_confirmed','host_connected','game_launched','player_connected','active')`, [playerId]);
      if (playerLive.rowCount) throw new AppError(409, "You already have an active reservation or game session");
      const found = await client.query(`SELECT i.id, i.machine_id, i.game_id, i.enabled,
        m.base_price_per_hour_paise, m.hosting_enabled, m.last_seen, m.owner_id,
        g.rights_status,g.is_demo_free,g.personal_only,g.shared_free,g.created_by AS game_owner_id,
        m.personal_only AS machine_personal_only FROM installations i JOIN machines m ON m.id=i.machine_id
        JOIN games g ON g.id=i.game_id WHERE i.id=$1 AND g.id<>$2 FOR UPDATE OF m`,
        [installationId, "00000000-0000-4000-8000-000000000001"]);
      const installation = found.rows[0];
      if (!installation) throw new AppError(404, "Installation not found");
      const live = await client.query(`SELECT id FROM sessions WHERE machine_id=$1
        AND status IN ('reserved','payment_confirmed','host_connected','game_launched','player_connected','active')`, [installation.machine_id]);
      const blocked = reservationBlock({ ownerId: installation.owner_id, rightsStatus: installation.rights_status,
        gameOwnerId: installation.game_owner_id, personalOnly: installation.personal_only,
        sharedFree: installation.shared_free,
        machinePersonalOnly: installation.machine_personal_only,
        installationEnabled: installation.enabled, hostingEnabled: installation.hosting_enabled,
        lastSeen: installation.last_seen ? new Date(installation.last_seen) : null,
        occupied: Boolean(live.rowCount) }, playerId);
      if (blocked) throw new AppError(/cleared|access denied|reserved for personal/.test(blocked) ? 403 : 409, blocked);
      const demand = await client.query(`SELECT count(*)::integer AS n FROM sessions
        WHERE game_id=$1 AND created_at > now() - interval '15 minutes' AND payment_id IS NOT NULL
        AND status <> 'failed'`, [installation.game_id]);
      const rate = installation.is_demo_free ? 0 : pricePerHourPaise(installation.base_price_per_hour_paise, demand.rows[0].n);
      const prepay = prepaidAmountPaise(rate, minutes);
      await client.query(`INSERT INTO sessions(id,player_id,machine_id,installation_id,game_id,status,reserved_minutes,
        rate_per_hour_paise,prepay_amount_paise,reservation_expires_at)
        VALUES($1,$2,$3,$4,$5,'reserved',$6,$7,$8,now()+interval '5 minutes')`,
        [sessionId, playerId, installation.machine_id, installationId, installation.game_id, minutes, rate, prepay]);
      return installation.is_demo_free ? 0 : installation.base_price_per_hour_paise as number;
    });
    const session = (await this.get(sessionId))!;
    this.onChanged(session);
    return { session, quote: { amountPaise: session.prepayAmountPaise, pricePerHourPaise: session.ratePerHourPaise,
      basePricePerHourPaise: base, surgePaise: session.ratePerHourPaise - base, minutes,
      amountCoinUnits: paiseToCoinUnits(session.prepayAmountPaise),
      rateCoinUnitsPerHour: paiseToCoinUnits(session.ratePerHourPaise), coinScale: 100 } };
  }

  async paymentOrder(sessionId: string, playerId: string): Promise<{ orderId: string; amountPaise: number; currency: "INR"; keyId: string | null; mode: "free" | "mock" | "razorpay" | "coins" }> {
    const result = await pool.query(`SELECT s.*,g.is_demo_free,o.provider_order_id, o.provider
      FROM sessions s JOIN games g ON g.id=s.game_id LEFT JOIN payment_orders o ON o.session_id=s.id WHERE s.id=$1 AND s.player_id=$2`, [sessionId, playerId]);
    const row = result.rows[0];
    if (!row) throw new AppError(404, "Session not found");
    if (row.status !== "reserved" || new Date(row.reservation_expires_at).getTime() < Date.now()) {
      throw new AppError(409, "Reservation has expired");
    }
    if (row.provider_order_id) return { orderId: row.provider_order_id, amountPaise: row.prepay_amount_paise,
      currency: "INR", keyId: row.provider === "razorpay" ? this.config.razorpayKeyId : null,
      mode: row.provider };
    const mode = row.is_demo_free ? "free" : this.config.mockPayments ? "mock" : "razorpay";
    if (mode === "razorpay" && !this.razorpay.configured()) throw new AppError(503, "Payments are not configured");
    const orderId = mode === "free" ? `free_${sessionId}` : mode === "mock" ? `mock_${randomUUID()}` :
      (await this.razorpay.createOrder(row.prepay_amount_paise, sessionId)).id;
    await pool.query(`INSERT INTO payment_orders(id,session_id,provider,provider_order_id,amount_paise)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT (session_id) DO NOTHING`,
      [randomUUID(), sessionId, mode, orderId, row.prepay_amount_paise]);
    const stored = await pool.query(`SELECT provider,provider_order_id FROM payment_orders WHERE session_id=$1`, [sessionId]);
    const actual = stored.rows[0];
    return { orderId: actual.provider_order_id, amountPaise: row.prepay_amount_paise,
      currency: "INR", keyId: actual.provider === "razorpay" ? this.config.razorpayKeyId : null,
      mode: actual.provider };
  }

  async payWithCoins(sessionId: string, playerId: string): Promise<PublicSession> {
    const changed = await transaction(async (client) => {
      const rows = await client.query(`SELECT s.*,o.provider FROM sessions s
        LEFT JOIN payment_orders o ON o.session_id=s.id WHERE s.id=$1 AND s.player_id=$2 FOR UPDATE OF s`, [sessionId, playerId]);
      const row = rows.rows[0];
      if (!row) throw new AppError(404, "Session not found");
      if (row.provider && row.provider !== "coins") throw new AppError(409, "A different payment method is already selected");
      const paymentId = `coins_${sessionId}`;
      if (row.payment_id === paymentId && row.status !== "reserved") return false;
      if (row.status !== "reserved" || new Date(row.reservation_expires_at).getTime() < Date.now()) {
        throw new AppError(409, "Reservation has expired");
      }
      const heldUnits = paiseToCoinUnits(row.prepay_amount_paise);
      if (heldUnits === 0) throw new AppError(409, "Free reservations do not require coins");
      if (!validCoinUnits(heldUnits)) throw new AppError(409, "Reservation quote is not payable with coins");
      await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [playerId]);
      const balance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [playerId]);
      const balanceUnits = Number(balance.rows[0].balance);
      if (!Number.isSafeInteger(balanceUnits) || balanceUnits < heldUnits) throw new AppError(402, "Not enough coins for this reservation");
      if (!row.provider) await client.query(`INSERT INTO payment_orders(id,session_id,provider,provider_order_id,amount_paise,status)
        VALUES($1,$2,'coins',$3,$4,'paid')`, [randomUUID(), sessionId, paymentId, row.prepay_amount_paise]);
      await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,session_id)
        VALUES($1,$2,$3,'session_spend',$4)`, [randomUUID(), playerId, -heldUnits, sessionId]);
      await client.query(`UPDATE sessions SET payment_id=$2,status='payment_confirmed',updated_at=now(),
        settlement_status='none' WHERE id=$1`, [sessionId, paymentId]);
      return true;
    });
    const session = (await this.get(sessionId))!;
    if (changed) {
      this.onStart(session);
      this.onChanged(session);
    }
    return session;
  }

  async confirmPayment(sessionId: string, orderId: string, paymentId: string): Promise<PublicSession> {
    const result = await transaction(async (client) => {
      const rows = await client.query(`SELECT s.*, o.provider_order_id,o.amount_paise
        FROM sessions s JOIN payment_orders o ON o.session_id=s.id WHERE s.id=$1 FOR UPDATE OF s`, [sessionId]);
      const row = rows.rows[0];
      if (!row || row.provider_order_id !== orderId) throw new AppError(400, "Payment order does not match session");
      if (row.amount_paise !== row.prepay_amount_paise) throw new AppError(409, "Payment amount does not match quote");
      const expired = new Date(row.reservation_expires_at).getTime() < Date.now();
      const decision = paymentConfirmationDecision(row.payment_id, paymentId, row.status, expired);
      if (decision === "replay") return { changed: false, expired: false };
      if (decision === "conflict") throw new AppError(409, "Session already has a different payment or is not awaiting payment");
      await client.query(`UPDATE sessions SET payment_id=$2,status=$3,updated_at=now(),
        charge_amount_paise=$4,refund_amount_paise=$5,host_earnings_paise=$4,settlement_status=$6
        WHERE id=$1`, [sessionId, paymentId, expired ? "failed" : "payment_confirmed",
          expired ? 0 : null, expired ? row.prepay_amount_paise : null,
          expired ? "pending_refund" : "none"]);
      await client.query("UPDATE payment_orders SET status='paid' WHERE session_id=$1", [sessionId]);
      return { changed: true, expired };
    });
    const session = (await this.get(sessionId))!;
    if (result.expired) await this.settle(sessionId);
    if (result.changed && !result.expired) this.onStart(session);
    this.onChanged(session);
    return session;
  }

  async advance(sessionId: string, machineId: string, status: SessionStatus): Promise<PublicSession> {
    const changed = await transaction(async (client) => {
      const rows = await client.query("SELECT status,player_playback_ready_at FROM sessions WHERE id=$1 AND machine_id=$2 FOR UPDATE", [sessionId, machineId]);
      if (!rows.rows[0]) throw new AppError(404, "Session not found for host");
      const current = rows.rows[0].status as SessionStatus;
      if (isStaleProgress(current, status)) return false;
      if (status === "active" && !rows.rows[0].player_playback_ready_at) {
        throw new AppError(409, "Player playback has not been confirmed");
      }
      if (!canAdvance(current, status)) throw new AppError(409, "Invalid session transition");
      await client.query(`UPDATE sessions SET status=$2,active_at=CASE WHEN $2='active' THEN now() ELSE active_at END,
        updated_at=now() WHERE id=$1`, [sessionId, status]);
      return true;
    });
    const session = (await this.get(sessionId))!;
    if (changed) this.onChanged(session);
    return session;
  }

  async markPlaybackReady(sessionId: string, playerId: string): Promise<PublicSession> {
    const changed = await transaction(async (client) => {
      const rows = await client.query(`SELECT status,player_playback_ready_at FROM sessions
        WHERE id=$1 AND player_id=$2 FOR UPDATE`, [sessionId, playerId]);
      const row = rows.rows[0];
      if (!row) throw new AppError(404, "Session not found for player");
      if (row.status === "active" && row.player_playback_ready_at) return false;
      if (!["game_launched", "player_connected"].includes(row.status)) {
        throw new AppError(409, "Session is not ready for player playback");
      }
      await client.query(`UPDATE sessions SET status='active',active_at=coalesce(active_at,now()),
        player_playback_ready_at=coalesce(player_playback_ready_at,now()),updated_at=now() WHERE id=$1`, [sessionId]);
      return true;
    });
    const session = (await this.get(sessionId))!;
    if (changed) this.onChanged(session);
    return session;
  }

  async end(sessionId: string, reason: string): Promise<PublicSession> {
    const changed = await transaction(async (client) => {
      const rows = await client.query("SELECT * FROM sessions WHERE id=$1 FOR UPDATE", [sessionId]);
      const row = rows.rows[0];
      if (!row) throw new AppError(404, "Session not found");
      if (["failed", "ended", "usage_finalized", "settled"].includes(row.status)) return false;
      const paid = Boolean(row.payment_id);
      const seconds = row.active_at ? Math.max(0, (Date.now() - new Date(row.active_at).getTime()) / 1000) : 0;
      let charge = 0, refund = 0;
      if (paid) {
        const order = await client.query("SELECT provider FROM payment_orders WHERE session_id=$1", [sessionId]);
        if (order.rows[0]?.provider === "coins") {
          charge = isHostFault(reason) ? 0 : usageChargePaise(row.rate_per_hour_paise, seconds, row.prepay_amount_paise);
          refund = row.prepay_amount_paise - charge;
        } else {
          ({ charge, refund } = settleUsagePaise(row.rate_per_hour_paise, seconds,
            row.prepay_amount_paise, isHostFault(reason)));
        }
      }
      await client.query(`UPDATE sessions SET status='usage_finalized',ended_at=now(),end_reason=$2,
        charge_amount_paise=$3,refund_amount_paise=$4,host_earnings_paise=$3,
        settlement_status=$5,updated_at=now() WHERE id=$1`,
        [sessionId, reason, charge, refund, paid ? (refund > 0 ? "pending_refund" : "pending_payout") : "settled"]);
      if (isHostFault(reason)) {
        await client.query("UPDATE machines SET reliability=greatest(0,reliability-10) WHERE id=$1", [row.machine_id]);
      } else if (row.active_at) {
        await client.query("UPDATE machines SET reliability=least(100,reliability+1) WHERE id=$1", [row.machine_id]);
      }
      return true;
    });
    let session = (await this.get(sessionId))!;
    if (changed) {
      this.onChanged(session);
      try { await this.settle(sessionId); } catch (error) { console.error("Settlement deferred", sessionId, error); }
      session = (await this.get(sessionId))!;
      this.onChanged(session);
    }
    return session;
  }

  async settle(sessionId: string): Promise<void> {
    if (this.settling.has(sessionId)) return;
    this.settling.add(sessionId);
    try { await this.settleUnlocked(sessionId); }
    finally { this.settling.delete(sessionId); }
  }

  private async settleUnlocked(sessionId: string): Promise<void> {
    const found = await pool.query(`SELECT s.*,o.provider,m.owner_id,p.linked_account_id
      FROM sessions s JOIN machines m ON m.id=s.machine_id
      LEFT JOIN payment_orders o ON o.session_id=s.id
      LEFT JOIN host_payout_accounts p ON p.user_id=m.owner_id WHERE s.id=$1`, [sessionId]);
    const row = found.rows[0];
    if (!row || !row.payment_id || !["usage_finalized", "failed"].includes(row.status)) return;
    if (row.settlement_status === "settled") return;
    if (row.provider === "coins") {
      await transaction(async (client) => {
        const locked = await client.query(`SELECT s.*,m.owner_id FROM sessions s JOIN machines m ON m.id=s.machine_id
          WHERE s.id=$1 FOR UPDATE OF s`, [sessionId]);
        const session = locked.rows[0];
        if (!session || session.settlement_status === "settled" || !["usage_finalized", "failed"].includes(session.status)) return;
        const spent = await client.query("SELECT -delta AS units FROM coin_ledger WHERE session_id=$1 AND user_id=$2 AND kind='session_spend'", [sessionId, session.player_id]);
        const heldUnits = Number(spent.rows[0]?.units ?? 0);
        const chargedUnits = paiseToCoinUnits(session.charge_amount_paise ?? 0);
        if (!Number.isSafeInteger(heldUnits) || !Number.isSafeInteger(chargedUnits) || chargedUnits > heldUnits) {
          throw new Error("Coin settlement exceeds reserved balance");
        }
        const refundUnits = heldUnits - chargedUnits;
        if (refundUnits > 0) await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,session_id)
          VALUES($1,$2,$3,'session_refund',$4) ON CONFLICT DO NOTHING`, [randomUUID(), session.player_id, refundUnits, sessionId]);
        if (chargedUnits > 0) {
          await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [session.owner_id]);
          const hostBalance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [session.owner_id]);
          const hostUnits = Number(hostBalance.rows[0].balance);
          if (!Number.isSafeInteger(hostUnits) || hostUnits > Number.MAX_SAFE_INTEGER - chargedUnits) {
            throw new Error("Host coin balance would exceed the supported integer range");
          }
          await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,session_id)
            VALUES($1,$2,$3,'session_earn',$4) ON CONFLICT DO NOTHING`, [randomUUID(), session.owner_id, chargedUnits, sessionId]);
        }
        await client.query("UPDATE sessions SET settlement_status='settled',status='settled',updated_at=now() WHERE id=$1", [sessionId]);
      });
      return;
    }
    if (row.refund_amount_paise > 0) {
      try {
        const refund = row.provider === "mock" || row.provider === "free" ?
          { id: `mock_refund_${sessionId}`, status: "processed" } : row.refund_id ?
          await this.razorpay.fetchRefund(row.refund_id) :
          await this.razorpay.ensureRefund(row.payment_id, row.refund_amount_paise, sessionId);
        if (!refund) throw new Error("Refund was not created");
        await pool.query(`UPDATE sessions SET refund_id=$2,settlement_status=$3,updated_at=now() WHERE id=$1`,
          [sessionId, refund.id, refund.status === "processed" ? "pending_payout" : "pending_refund"]);
        if (refund.status !== "processed") return;
      } catch (error) {
        await pool.query("UPDATE sessions SET settlement_status='failed_refund' WHERE id=$1", [sessionId]);
        throw error;
      }
    }
    if (row.host_earnings_paise <= 0) {
      await pool.query("UPDATE sessions SET settlement_status='settled',status=CASE WHEN status='failed' THEN 'failed' ELSE 'settled' END WHERE id=$1", [sessionId]);
      return;
    }
    const earningStatus = row.provider === "mock" ? "mock" : "pending";
    await pool.query(`INSERT INTO earnings(session_id,machine_id,owner_id,amount_paise,status)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT (session_id) DO NOTHING`,
      [sessionId, row.machine_id, row.owner_id, row.host_earnings_paise, earningStatus]);
    if (row.provider === "mock") {
      await pool.query("UPDATE sessions SET settlement_status='settled',status='settled' WHERE id=$1", [sessionId]);
      return;
    }
    if (!row.linked_account_id) {
      await pool.query("UPDATE sessions SET settlement_status='pending_payout' WHERE id=$1", [sessionId]);
      return;
    }
    const prior = await pool.query("SELECT provider_transfer_id FROM earnings WHERE session_id=$1", [sessionId]);
    if (prior.rows[0]?.provider_transfer_id) return;
    try {
      const transferId = await this.razorpay.ensureTransfer(row.payment_id, row.linked_account_id, row.host_earnings_paise, sessionId);
      await transaction(async (client: PoolClient) => {
        await client.query("UPDATE earnings SET provider_transfer_id=$2,status='transferred',updated_at=now() WHERE session_id=$1", [sessionId, transferId]);
        await client.query("UPDATE sessions SET settlement_status='settled',status='settled',updated_at=now() WHERE id=$1", [sessionId]);
      });
    } catch (error) {
      await pool.query("UPDATE earnings SET status='failed',updated_at=now() WHERE session_id=$1", [sessionId]);
      await pool.query("UPDATE sessions SET settlement_status='failed_payout' WHERE id=$1", [sessionId]);
      throw error;
    }
  }
}
