/** Legacy cash-only helpers. Existing INR records and settlement reconciliation still use paise. */
export function pricePerHourPaise(basePaise: number, recentDemand: number): number {
  if (!Number.isInteger(basePaise) || basePaise < 1000 || basePaise > 5000) {
    throw new Error("Base hourly price must be ₹10–₹50");
  }
  const demand = Math.max(0, Math.floor(recentDemand));
  const multiplierBasisPoints = Math.min(12_000, 10_000 + demand * 500);
  return Math.round((basePaise * multiplierBasisPoints) / 10_000);
}

export const MIN_HOST_RATE_COIN_UNITS_PER_HOUR = 1_000; // 10 coins
export const MAX_HOST_RATE_COIN_UNITS_PER_HOUR = 5_000; // 50 coins
export const DEFAULT_HOST_RATE_COIN_UNITS_PER_HOUR = 2_000; // 20 coins
export const DEFAULT_COIN_SESSION_PRICE_UNITS = 500; // 5 coins
export const COIN_PRICING_MODE = "fixed_per_session" as const;
export const HOST_SHARE_BASIS_POINTS = 10_000;
export const PLATFORM_FEE_BASIS_POINTS = 0;
export const MAX_GAME_VALUE_MULTIPLIER_BPS = 12_500;
export const MAX_DEMAND_MULTIPLIER_BPS = 12_000;

export interface CoinPriceComponents {
  rateCoinUnitsPerHour: number;
  baseRateCoinUnitsPerHour: number;
  gameValueMultiplierBps: number;
  demandMultiplierBps: number;
  demandReservations15m: number;
}

/**
 * Game references are operator-reviewed internal coin benchmarks, never store prices.
 * Each 25 reference coins adds 1%, capped at 25%; null/zero adds nothing.
 */
export function gameValueMultiplierBasisPoints(referencePriceCoinUnits: number | null): number {
  if (referencePriceCoinUnits === null || referencePriceCoinUnits <= 0) return 10_000;
  if (!Number.isSafeInteger(referencePriceCoinUnits)) throw new Error("Game reference price must be a safe integer coin amount");
  return Math.min(MAX_GAME_VALUE_MULTIPLIER_BPS, 10_000 + Math.floor(referencePriceCoinUnits / 2_500) * 100);
}

/** Price only when recent paid reservations outnumber ready suppliers. Each additional whole
 * demand-to-supply step adds 5%, capped at 20%; the persisted demand count remains raw. */
export function demandMultiplierBasisPoints(recentPaidReservations: number, availableSuppliers = 1): number {
  if (!Number.isFinite(recentPaidReservations)) throw new Error("Recent demand must be finite");
  if (!Number.isFinite(availableSuppliers) || availableSuppliers < 0) throw new Error("Available suppliers must be a non-negative finite count");
  const demand = Math.max(0, Math.floor(recentPaidReservations));
  const suppliers = Math.max(0, Math.floor(availableSuppliers));
  const pressure = demand / Math.max(1, suppliers);
  const surchargeSteps = pressure > 1 ? Math.ceil(pressure) - 1 : 0;
  return Math.min(MAX_DEMAND_MULTIPLIER_BPS, 10_000 + surchargeSteps * 500);
}

/**
 * Hardware cost remains the floor even when a game has a zero reference value.
 * Components are rounded once into integer centicoins and are persisted with the reservation.
 */
export function coinPricePerHour(
  baseRateCoinUnitsPerHour: number,
  referencePriceCoinUnits: number | null,
  recentPaidReservations: number,
  availableSuppliers = 1
): CoinPriceComponents {
  if (!Number.isSafeInteger(baseRateCoinUnitsPerHour) ||
      baseRateCoinUnitsPerHour < MIN_HOST_RATE_COIN_UNITS_PER_HOUR ||
      baseRateCoinUnitsPerHour > MAX_HOST_RATE_COIN_UNITS_PER_HOUR) {
    throw new Error("Base hourly host rate must be 10–50 coins");
  }
  const gameValueMultiplierBps = gameValueMultiplierBasisPoints(referencePriceCoinUnits);
  const demandMultiplierBps = demandMultiplierBasisPoints(recentPaidReservations, availableSuppliers);
  const multiplierScale = 100_000_000n;
  const numerator = BigInt(baseRateCoinUnitsPerHour) * BigInt(gameValueMultiplierBps) * BigInt(demandMultiplierBps);
  const rateCoinUnitsPerHour = Number((numerator + multiplierScale / 2n) / multiplierScale);
  return { rateCoinUnitsPerHour, baseRateCoinUnitsPerHour, gameValueMultiplierBps,
    demandMultiplierBps, demandReservations15m: Math.max(0, Math.floor(recentPaidReservations)) };
}

export function prepaidCoinUnits(rateCoinUnitsPerHour: number, minutes: number): number {
  if (![15, 30, 60].includes(minutes)) throw new Error("Reservation must be 15, 30, or 60 minutes");
  if (!Number.isSafeInteger(rateCoinUnitsPerHour) || rateCoinUnitsPerHour < 0) throw new Error("Coin rate must be a non-negative safe integer");
  return Math.ceil((rateCoinUnitsPerHour * minutes) / 60);
}

export function usageChargeCoinUnits(rateCoinUnitsPerHour: number, activeSeconds: number, reservedCoinUnits: number): number {
  if (activeSeconds <= 0 || rateCoinUnitsPerHour <= 0) return 0;
  return Math.min(reservedCoinUnits, Math.max(1, Math.round((rateCoinUnitsPerHour * activeSeconds) / 3600)));
}

/** Floor the host share; the treasury receives the exact integer remainder. */
export function splitCoinCharge(chargedCoinUnits: number, hostShareBasisPoints = HOST_SHARE_BASIS_POINTS): { hostCoinUnits: number; treasuryFeeCoinUnits: number } {
  if (!Number.isSafeInteger(chargedCoinUnits) || chargedCoinUnits < 0 ||
      !Number.isInteger(hostShareBasisPoints) || hostShareBasisPoints < 0 || hostShareBasisPoints > 10_000) {
    throw new Error("Invalid coin settlement amount or share");
  }
  const hostCoinUnits = Number((BigInt(chargedCoinUnits) * BigInt(hostShareBasisPoints)) / 10_000n);
  return { hostCoinUnits, treasuryFeeCoinUnits: chargedCoinUnits - hostCoinUnits };
}

export function prepaidAmountPaise(hourlyPaise: number, minutes: number): number {
  if (![15, 30, 60].includes(minutes)) throw new Error("Reservation must be 15, 30, or 60 minutes");
  return Math.ceil((hourlyPaise * minutes) / 60);
}

export function usageChargePaise(hourlyPaise: number, activeSeconds: number, prepaidPaise: number): number {
  if (activeSeconds <= 0) return 0;
  return Math.min(prepaidPaise, Math.max(1, Math.round((hourlyPaise * activeSeconds) / 3600)));
}

/** Provider transfers and refunds have a ₹1 minimum; tiny amounts favor the player. */
export function settleUsagePaise(hourlyPaise: number, activeSeconds: number, prepaidPaise: number, hostFault: boolean): { charge: number; refund: number } {
  if (hostFault || prepaidPaise === 0) return { charge: 0, refund: prepaidPaise };
  let charge = usageChargePaise(hourlyPaise, activeSeconds, prepaidPaise);
  if (charge > 0 && charge < 100) charge = 0;
  let refund = prepaidPaise - charge;
  if (refund > 0 && refund < 100) { refund = 100; charge = prepaidPaise - refund; }
  return { charge, refund };
}
