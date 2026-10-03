import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, transaction } from "./db.js";
import { canAdvance, isHostFault, isStaleProgress, type SessionStatus } from "./lifecycle.js";
import {
  coinPricePerHour, prepaidCoinUnits, settleUsagePaise, splitCoinCharge, usageChargeCoinUnits,
  HOST_SHARE_BASIS_POINTS, PLATFORM_FEE_BASIS_POINTS
} from "./pricing.js";
import { Razorpay, paymentConfirmationDecision } from "./payments.js";
import { reservationBlock } from "./reservations.js";
import { validCoinUnits } from "./coins.js";
import { PAID_COIN_DEMAND_PREDICATE } from "./demand.js";
import type { Config } from "./config.js";

export class AppError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export interface PublicSession {
  id: string; playerId: string; machineId: string; installationId: string; gameId: string;
  gameTitle: string; machineName: string; status: SessionStatus; reservedMinutes: number; isDemoFree: boolean;
  personalOnly: boolean; communityPublished: boolean; gameplayMode: "unknown" | "offline" | "online";
  paymentMode: string | null;
  currency: "COIN" | "INR" | null;
  playbackReadyAt: string | null;
  ratePerHourPaise: number | null; prepayAmountPaise: number | null; chargeAmountPaise: number | null;
  rateCoinUnitsPerHour: number | null; baseRateCoinUnitsPerHour: number | null; hardwareBaseCoinUnitsPerHour: number | null;
  prepayCoinUnits: number | null; reservedCoinUnits: number | null;
  chargeCoinUnits: number | null; refundCoinUnits: number | null; hostEarningsCoinUnits: number | null;
  coinScale: number;
  refundAmountPaise: number | null; hostEarningsPaise: number | null;
  gameReferencePriceCoinUnits: number | null; gameValueMultiplierBps: number | null;
  demandMultiplierBps: number | null; demandReservations15m: number | null;
  hostShareBasisPoints: number | null; platformFeeBasisPoints: number | null;
  activeAt: string | null; endedAt: string | null; endReason: string | null;
  startedAt: string | null; amountPaise: number | null; durationSeconds: number | null;
  pricePerHourPaise: number | null; reason: string | null;
  settlementStatus: string; createdAt: string;
}

export function publicSession(row: Record<string, any>): PublicSession {
  const currency = row.currency_code === "COIN" || row.currency_code === "INR" ? row.currency_code : null;
  const coin = currency === "COIN";
  const inr = currency === "INR";
  return {
    id: row.id, playerId: row.player_id, machineId: row.machine_id,
    installationId: row.installation_id, gameId: row.game_id,
    gameTitle: row.game_title, machineName: row.machine_name, isDemoFree: row.is_demo_free,
    // This flag selects the owner's private launch profile. A community player
    // may use a personal title, but that does not make them the machine owner.
    personalOnly: Boolean(row.personal_only) && row.player_id === row.machine_owner_id,
    communityPublished: Boolean(row.community_published),
    gameplayMode: row.gameplay_mode ?? "unknown",
    paymentMode: row.payment_provider ?? null,
    currency,
    playbackReadyAt: row.player_playback_ready_at?.toISOString() ?? null,
    status: row.status, reservedMinutes: row.reserved_minutes,
    ratePerHourPaise: inr ? row.rate_per_hour_paise : null,
    prepayAmountPaise: inr ? row.prepay_amount_paise : null,
    rateCoinUnitsPerHour: coin ? Number(row.rate_coin_units_per_hour ?? 0) : null,
    baseRateCoinUnitsPerHour: coin ? Number(row.base_rate_coin_units_per_hour ?? 0) : null,
    hardwareBaseCoinUnitsPerHour: coin ? Number(row.base_rate_coin_units_per_hour ?? 0) : null,
    prepayCoinUnits: coin ? Number(row.prepay_coin_units ?? 0) : null,
    reservedCoinUnits: coin ? Number(row.prepay_coin_units ?? 0) : null,
    chargeCoinUnits: coin && row.charge_coin_units !== null ? Number(row.charge_coin_units) : null,
    refundCoinUnits: coin && row.refund_coin_units !== null ? Number(row.refund_coin_units) : null,
    hostEarningsCoinUnits: coin && row.host_earnings_coin_units !== null ? Number(row.host_earnings_coin_units) : null,
    coinScale: 100,
    chargeAmountPaise: inr ? row.charge_amount_paise : null,
    refundAmountPaise: inr ? row.refund_amount_paise : null,
    hostEarningsPaise: inr ? row.host_earnings_paise : null,
    gameReferencePriceCoinUnits: coin && row.game_reference_price_coin_units !== null && row.game_reference_price_coin_units !== undefined ? Number(row.game_reference_price_coin_units) : null,
    gameValueMultiplierBps: row.game_value_multiplier_bps === null || row.game_value_multiplier_bps === undefined ? null : Number(row.game_value_multiplier_bps),
    demandMultiplierBps: row.demand_multiplier_bps === null || row.demand_multiplier_bps === undefined ? null : Number(row.demand_multiplier_bps),
    demandReservations15m: row.demand_reservations_15m === null || row.demand_reservations_15m === undefined ? null : Number(row.demand_reservations_15m),
    hostShareBasisPoints: row.host_share_basis_points === null || row.host_share_basis_points === undefined ? null : Number(row.host_share_basis_points),
    platformFeeBasisPoints: row.platform_fee_basis_points === null || row.platform_fee_basis_points === undefined ? null : Number(row.platform_fee_basis_points),
    activeAt: row.active_at?.toISOString() ?? null, endedAt: row.ended_at?.toISOString() ?? null,
    startedAt: row.active_at?.toISOString() ?? null, amountPaise: inr ? row.charge_amount_paise : null,
    durationSeconds: row.active_at && row.ended_at ? Math.max(0, Math.round((new Date(row.ended_at).getTime() - new Date(row.active_at).getTime()) / 1000)) : null,
    pricePerHourPaise: inr ? row.rate_per_hour_paise : null, reason: row.end_reason,
    endReason: row.end_reason, settlementStatus: row.settlement_status,
    createdAt: row.created_at.toISOString()
  };
}

export const SESSION_SELECT = `SELECT s.*, g.title AS game_title, g.is_demo_free, g.personal_only, g.community_published,
    g.gameplay_mode, m.name AS machine_name,m.owner_id AS machine_owner_id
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

  async reserve(playerId: string, installationId: string, minutes: number): Promise<{ session: PublicSession; quote: {
    currency: "COIN"; gameplayMode: "offline"; amountCoinUnits: number; rateCoinUnitsPerHour: number; baseRateCoinUnitsPerHour: number;
    hardwareBaseCoinUnitsPerHour: number; gameReferencePriceCoinUnits: number | null; gameValueMultiplierBps: number;
    demandMultiplierBps: number; demandReservations15m: number; hostShareBasisPoints: number;
    platformFeeBasisPoints: number; minutes: number; coinScale: number
  } }> {
    if (![15, 30, 60].includes(minutes)) throw new AppError(400, "Choose 15, 30, or 60 minutes");
    const sessionId = randomUUID();
    const pricing = await transaction(async (client) => {
      await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [playerId]);
      const playerLive = await client.query(`SELECT id FROM sessions WHERE player_id=$1
        AND status IN ('reserved','payment_confirmed','host_connected','game_launched','player_connected','active')`, [playerId]);
      if (playerLive.rowCount) throw new AppError(409, "You already have an active reservation or game session");
      const found = await client.query(`SELECT i.id, i.machine_id, i.game_id, i.enabled,
        m.base_rate_coin_units_per_hour, m.hosting_enabled, m.last_seen, m.owner_id,
        g.rights_status,g.is_demo_free,g.personal_only,g.shared_free,g.community_published,g.gameplay_mode,g.library_hidden,
        g.created_by AS game_owner_id,
        g.reference_price_coin_units,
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
        communityPublished: installation.community_published,
        machinePersonalOnly: installation.machine_personal_only,
        gameplayMode: installation.gameplay_mode, libraryHidden: installation.library_hidden,
        installationEnabled: installation.enabled, hostingEnabled: installation.hosting_enabled,
        lastSeen: installation.last_seen ? new Date(installation.last_seen) : null,
        occupied: Boolean(live.rowCount) }, playerId);
      if (blocked) throw new AppError(/cleared|access denied|reserved for personal/.test(blocked) ? 403 : 409, blocked);
      const demand = await client.query(`SELECT count(*)::integer AS n FROM sessions s
        JOIN payment_orders o ON o.session_id=s.id WHERE s.game_id=$1 AND s.created_at > now() - interval '15 minutes'
        AND o.provider='coins' AND ${PAID_COIN_DEMAND_PREDICATE}`, [installation.game_id]);
      const suppliers = await client.query(`SELECT count(DISTINCT m.id)::integer AS n
        FROM installations i JOIN machines m ON m.id=i.machine_id JOIN games g ON g.id=i.game_id
        WHERE i.game_id=$1 AND i.enabled AND m.hosting_enabled AND m.last_seen>now()-interval '30 seconds'
          AND g.gameplay_mode='offline' AND NOT g.library_hidden
          AND NOT EXISTS(SELECT 1 FROM sessions busy WHERE busy.machine_id=m.id
            AND busy.status=ANY($3::text[]))
          AND ((g.personal_only AND g.created_by=$2 AND m.owner_id=$2)
            OR (g.personal_only AND g.shared_free AND g.rights_status='cleared' AND m.owner_id=g.created_by)
            OR (g.personal_only AND g.community_published AND g.rights_status NOT IN ('revoked','blocked')
              AND m.owner_id=g.created_by)
            OR (NOT g.personal_only AND g.rights_status='cleared' AND NOT m.personal_only AND m.owner_id<>$2))`,
        [installation.game_id, playerId, ["reserved", "payment_confirmed", "host_connected", "game_launched", "player_connected", "active"]]);
      const ownComputer = installation.owner_id === playerId;
      const referencePrice = installation.reference_price_coin_units === null ? null : Number(installation.reference_price_coin_units);
      const measuredDemand = Number(demand.rows[0].n);
      const availableSuppliers = Number(suppliers.rows[0].n);
      const launchFree = ownComputer || this.config.freePlayEnabled;
      const effectiveReferencePrice = launchFree ? 0 : referencePrice;
      const components = launchFree ? {
        rateCoinUnitsPerHour: 0, baseRateCoinUnitsPerHour: 0, gameValueMultiplierBps: 10000,
        demandMultiplierBps: 10000, demandReservations15m: 0
      } : coinPricePerHour(Number(installation.base_rate_coin_units_per_hour), referencePrice, measuredDemand, availableSuppliers);
      const prepay = prepaidCoinUnits(components.rateCoinUnitsPerHour, minutes);
      await client.query(`INSERT INTO sessions(id,player_id,machine_id,installation_id,game_id,status,reserved_minutes,
        rate_per_hour_paise,prepay_amount_paise,currency_code,rate_coin_units_per_hour,base_rate_coin_units_per_hour,
        game_reference_price_coin_units,prepay_coin_units,
        game_value_multiplier_bps,demand_multiplier_bps,demand_reservations_15m,host_share_basis_points,
        platform_fee_basis_points,reservation_expires_at)
        VALUES($1,$2,$3,$4,$5,'reserved',$6,0,0,'COIN',$7,$8,$9,$10,$11,$12,$13,$14,$15,now()+interval '5 minutes')`,
        [sessionId, playerId, installation.machine_id, installationId, installation.game_id, minutes,
          components.rateCoinUnitsPerHour, components.baseRateCoinUnitsPerHour, effectiveReferencePrice, prepay,
          components.gameValueMultiplierBps, components.demandMultiplierBps,
          components.demandReservations15m, HOST_SHARE_BASIS_POINTS, PLATFORM_FEE_BASIS_POINTS]);
      return { ...components, referencePriceCoinUnits: effectiveReferencePrice };
    });
    const session = (await this.get(sessionId))!;
    this.onChanged(session);
    return { session, quote: { currency: "COIN", gameplayMode: "offline", amountCoinUnits: pricing.rateCoinUnitsPerHour === 0 ? 0 : session.prepayCoinUnits!,
      rateCoinUnitsPerHour: pricing.rateCoinUnitsPerHour, baseRateCoinUnitsPerHour: pricing.baseRateCoinUnitsPerHour,
      hardwareBaseCoinUnitsPerHour: pricing.baseRateCoinUnitsPerHour, gameReferencePriceCoinUnits: pricing.referencePriceCoinUnits,
      gameValueMultiplierBps: pricing.gameValueMultiplierBps, demandMultiplierBps: pricing.demandMultiplierBps,
      demandReservations15m: pricing.demandReservations15m,
      hostShareBasisPoints: Number(session.hostShareBasisPoints ?? HOST_SHARE_BASIS_POINTS),
      platformFeeBasisPoints: Number(session.platformFeeBasisPoints ?? PLATFORM_FEE_BASIS_POINTS), minutes, coinScale: 100 } };
  }

  async paymentOrder(sessionId: string, playerId: string): Promise<{ orderId: string; amountCoinUnits: number; currency: "COIN"; coinScale: number; keyId: null; mode: "free" }> {
    const result = await pool.query(`SELECT s.*,g.is_demo_free,o.provider_order_id,o.provider
      FROM sessions s JOIN games g ON g.id=s.game_id LEFT JOIN payment_orders o ON o.session_id=s.id WHERE s.id=$1 AND s.player_id=$2`, [sessionId, playerId]);
    const row = result.rows[0];
    if (!row) throw new AppError(404, "Session not found");
    if (row.status !== "reserved" || new Date(row.reservation_expires_at).getTime() < Date.now()) {
      throw new AppError(409, "Reservation has expired");
    }
    if (row.provider && row.provider !== "free") throw new AppError(409, "Cash checkout is disabled; this reservation requires coins");
    const amountCoinUnits = Number(row.prepay_coin_units ?? 0);
    if (row.currency_code !== "COIN" || amountCoinUnits !== 0) {
      throw new AppError(409, "Cash checkout is disabled; use coin checkout for this reservation");
    }
    if (row.provider_order_id) return { orderId: row.provider_order_id, amountCoinUnits: 0, currency: "COIN", coinScale: 100, keyId: null, mode: "free" };
    const orderId = `free_${sessionId}`;
    await pool.query(`INSERT INTO payment_orders(id,session_id,provider,provider_order_id,amount_paise,amount_coin_units)
      VALUES($1,$2,'free',$3,0,0) ON CONFLICT (session_id) DO NOTHING`, [randomUUID(), sessionId, orderId]);
    const stored = await pool.query("SELECT provider,provider_order_id FROM payment_orders WHERE session_id=$1", [sessionId]);
    const actual = stored.rows[0];
    if (actual.provider !== "free") throw new AppError(409, "Cash checkout is disabled; use coin checkout for this reservation");
    return { orderId: actual.provider_order_id, amountCoinUnits: 0, currency: "COIN", coinScale: 100, keyId: null, mode: "free" };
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
      const currentAccess = await client.query(`SELECT i.enabled,m.owner_id,m.personal_only AS machine_personal_only,
          m.hosting_enabled,m.last_seen,g.rights_status,g.personal_only,g.shared_free,g.community_published,
          g.gameplay_mode,g.library_hidden,g.created_by AS game_owner_id
        FROM sessions s JOIN installations i ON i.id=s.installation_id AND i.game_id=s.game_id
        JOIN machines m ON m.id=s.machine_id JOIN games g ON g.id=s.game_id
        WHERE s.id=$1 FOR UPDATE OF i,m,g`, [sessionId]);
      const access = currentAccess.rows[0];
      const accessBlock = !access ? "This title is no longer available for this reservation" : reservationBlock({
        ownerId: access.owner_id, rightsStatus: access.rights_status, gameOwnerId: access.game_owner_id,
        personalOnly: access.personal_only, sharedFree: access.shared_free,
        communityPublished: access.community_published, machinePersonalOnly: access.machine_personal_only,
        gameplayMode: access.gameplay_mode, libraryHidden: access.library_hidden,
        installationEnabled: access.enabled, hostingEnabled: access.hosting_enabled,
        lastSeen: access.last_seen ? new Date(access.last_seen) : null, occupied: false
      }, playerId);
      if (accessBlock) throw new AppError(409, `Game is no longer available: ${accessBlock}`);
      const heldUnits = Number(row.prepay_coin_units ?? 0);
      if (heldUnits === 0) throw new AppError(409, "Free personal sessions do not require coins");
      if (!validCoinUnits(heldUnits)) throw new AppError(409, "Reservation quote is not payable with coins");
      await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [playerId]);
      const balance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [playerId]);
      const balanceUnits = Number(balance.rows[0].balance);
      if (!Number.isSafeInteger(balanceUnits) || balanceUnits < heldUnits) throw new AppError(402, "Not enough coins for this reservation");
      if (!row.provider) await client.query(`INSERT INTO payment_orders(id,session_id,provider,provider_order_id,amount_paise,amount_coin_units,status)
        VALUES($1,$2,'coins',$3,0,$4,'paid')`, [randomUUID(), sessionId, paymentId, heldUnits]);
      await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,session_id)
        VALUES($1,$2,$3,'session_spend',$4)`, [randomUUID(), playerId, -heldUnits, sessionId]);
      await client.query(`UPDATE sessions SET payment_id=$2,status='payment_confirmed',updated_at=now(),
        startup_expires_at=now()+interval '4 minutes',settlement_status='none' WHERE id=$1`, [sessionId, paymentId]);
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
      const rows = await client.query(`SELECT s.*, o.provider_order_id,o.amount_paise,o.provider
        FROM sessions s JOIN payment_orders o ON o.session_id=s.id WHERE s.id=$1 FOR UPDATE OF s`, [sessionId]);
      const row = rows.rows[0];
      if (!row || row.provider_order_id !== orderId) throw new AppError(400, "Payment order does not match session");
      if (row.amount_paise !== row.prepay_amount_paise) throw new AppError(409, "Payment amount does not match quote");
      const expired = new Date(row.reservation_expires_at).getTime() < Date.now();
      const decision = paymentConfirmationDecision(row.payment_id, paymentId, row.status, expired);
      if (decision === "replay") return { changed: false, expired: false };
      if (decision === "conflict") throw new AppError(409, "Session already has a different payment or is not awaiting payment");
      if (row.provider === "free") {
        const current = await client.query(`SELECT i.enabled,m.owner_id,m.personal_only AS machine_personal_only,
            m.hosting_enabled,m.last_seen,g.rights_status,g.personal_only,g.shared_free,g.community_published,
            g.gameplay_mode,g.library_hidden,g.created_by AS game_owner_id,
            EXISTS(SELECT 1 FROM sessions busy WHERE busy.machine_id=s.machine_id AND busy.id<>s.id
              AND busy.status=ANY($2::text[])) AS occupied
          FROM sessions s JOIN installations i ON i.id=s.installation_id AND i.game_id=s.game_id
          JOIN machines m ON m.id=s.machine_id JOIN games g ON g.id=s.game_id
          WHERE s.id=$1 FOR UPDATE OF i,m,g`, [sessionId,
          ["reserved", "payment_confirmed", "host_connected", "game_launched", "player_connected", "active"]]);
        const access = current.rows[0];
        const blocked = !access ? "This title is no longer available for this reservation" : reservationBlock({
          ownerId: access.owner_id, rightsStatus: access.rights_status, gameOwnerId: access.game_owner_id,
          personalOnly: access.personal_only, sharedFree: access.shared_free, communityPublished: access.community_published,
          machinePersonalOnly: access.machine_personal_only, gameplayMode: access.gameplay_mode,
          libraryHidden: access.library_hidden, installationEnabled: access.enabled, hostingEnabled: access.hosting_enabled,
          lastSeen: access.last_seen ? new Date(access.last_seen) : null, occupied: access.occupied
        }, row.player_id);
        if (blocked) throw new AppError(409, `Game is no longer available: ${blocked}`);
      }
      await client.query(`UPDATE sessions SET payment_id=$2,status=$3,updated_at=now(),
        startup_expires_at=CASE WHEN currency_code='COIN' AND NOT $7 THEN now()+interval '4 minutes' ELSE startup_expires_at END,
        charge_amount_paise=$4,refund_amount_paise=$5,host_earnings_paise=$4,settlement_status=$6
        WHERE id=$1`, [sessionId, paymentId, expired ? "failed" : "payment_confirmed",
          expired ? 0 : null, expired ? row.prepay_amount_paise : null,
          expired ? "pending_refund" : "none", expired]);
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
      let charge = 0, refund = 0, hostEarnings = 0;
      let chargeCoinUnits: number | null = row.currency_code === "COIN" ? 0 : null;
      let refundCoinUnits: number | null = row.currency_code === "COIN" ? 0 : null;
      let hostEarningsCoinUnits: number | null = row.currency_code === "COIN" ? 0 : null;
      let legacyCharge: number | null = row.currency_code === "INR" ? 0 : null;
      let legacyRefund: number | null = row.currency_code === "INR" ? 0 : null;
      let legacyHostEarnings: number | null = row.currency_code === "INR" ? 0 : null;
      if (paid) {
        const order = await client.query("SELECT provider FROM payment_orders WHERE session_id=$1", [sessionId]);
        if (order.rows[0]?.provider === "coins") {
          const reservedUnits = Number(row.prepay_coin_units ?? 0);
          charge = isHostFault(reason) ? 0 : usageChargeCoinUnits(Number(row.rate_coin_units_per_hour ?? 0), seconds, reservedUnits);
          refund = reservedUnits - charge;
          const split = splitCoinCharge(charge, Number(row.host_share_basis_points ?? HOST_SHARE_BASIS_POINTS));
          hostEarnings = split.hostCoinUnits;
          chargeCoinUnits = charge;
          refundCoinUnits = refund;
          hostEarningsCoinUnits = hostEarnings;
        } else {
          ({ charge, refund } = settleUsagePaise(row.rate_per_hour_paise, seconds,
            row.prepay_amount_paise, isHostFault(reason)));
          hostEarnings = charge;
          legacyCharge = charge;
          legacyRefund = refund;
          legacyHostEarnings = hostEarnings;
        }
      }
      await client.query(`UPDATE sessions SET status='usage_finalized',ended_at=now(),end_reason=$2,
        charge_amount_paise=$3,refund_amount_paise=$4,host_earnings_paise=$5,
        charge_coin_units=$6,refund_coin_units=$7,host_earnings_coin_units=$8,
        settlement_status=$9,updated_at=now() WHERE id=$1`,
        [sessionId, reason, legacyCharge, legacyRefund, legacyHostEarnings,
          chargeCoinUnits, refundCoinUnits, hostEarningsCoinUnits,
          paid ? (refund > 0 ? "pending_refund" : "pending_payout") : "settled"]);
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
        await client.query("SELECT id FROM coin_treasury_accounts WHERE id=1 FOR UPDATE");
        await client.query("SELECT id FROM users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
          [[session.player_id, session.owner_id]]);
        const spent = await client.query("SELECT -delta AS units FROM coin_ledger WHERE session_id=$1 AND user_id=$2 AND kind='session_spend'", [sessionId, session.player_id]);
        const heldUnits = Number(spent.rows[0]?.units ?? 0);
        const chargedUnits = Number(session.charge_coin_units ?? 0);
        if (!Number.isSafeInteger(heldUnits) || !Number.isSafeInteger(chargedUnits) || chargedUnits > heldUnits) {
          throw new Error("Coin settlement exceeds reserved balance");
        }
        const refundUnits = heldUnits - chargedUnits;
        const hostUnits = Number(session.host_earnings_coin_units ?? splitCoinCharge(chargedUnits,
          Number(session.host_share_basis_points ?? HOST_SHARE_BASIS_POINTS)).hostCoinUnits);
        const feeUnits = chargedUnits - hostUnits;
        if (!Number.isSafeInteger(hostUnits) || hostUnits < 0 || hostUnits + feeUnits !== chargedUnits) {
          throw new Error("Coin settlement split does not reconcile");
        }
        if (refundUnits > 0) await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,session_id)
          VALUES($1,$2,$3,'session_refund',$4) ON CONFLICT DO NOTHING`, [randomUUID(), session.player_id, refundUnits, sessionId]);
        if (hostUnits > 0) {
          const hostBalance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [session.owner_id]);
          const currentHostBalance = Number(hostBalance.rows[0].balance);
          if (!Number.isSafeInteger(currentHostBalance) || currentHostBalance > Number.MAX_SAFE_INTEGER - hostUnits) {
            throw new Error("Host coin balance would exceed the supported integer range");
          }
          await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,session_id)
            VALUES($1,$2,$3,'session_earn',$4) ON CONFLICT DO NOTHING`, [randomUUID(), session.owner_id, hostUnits, sessionId]);
        }
        if (feeUnits > 0) {
          const treasuryBalance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_treasury_ledger");
          const currentTreasury = Number(treasuryBalance.rows[0].balance);
          if (!Number.isSafeInteger(currentTreasury) || currentTreasury > Number.MAX_SAFE_INTEGER - feeUnits) {
            throw new Error("Treasury coin balance would exceed the supported integer range");
          }
          await client.query(`INSERT INTO coin_treasury_ledger(id,delta,kind,session_id,idempotency_key)
            VALUES($1,$2,'session_fee',$3,$4) ON CONFLICT DO NOTHING`,
            [randomUUID(), feeUnits, sessionId, `session-fee:${sessionId}`]);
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
