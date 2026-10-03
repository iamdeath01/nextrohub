export const API_URL = (process.env.NEXT_PUBLIC_API_URL || "/api").replace(/\/$/, "");

export type User = {
  id: string;
  name: string;
  email: string;
  role?: string;
};

export type CoinCurrency = "COIN" | "INR" | null;
export type CoinPricingMode = "fixed_per_session" | "legacy_hourly";

export type Game = {
  id: string;
  title: string;
  installedMachines?: Array<{ id: string; name: string }>;
  gameplayMode?: "unknown" | "offline" | "online";
  libraryHidden?: boolean;
  imageUrl?: string | null;
  coinPricingMode?: CoinPricingMode;
  sessionPriceCoinUnits?: number | null;
  /** @deprecated Use sessionPriceCoinUnits. */
  fromPriceCoinUnits: number | null;
  availableHosts: number;
  activePlayers: number;
  surgeCoinUnits: number;
  baseRateCoinUnitsPerHour?: number;
  gameReferencePriceCoinUnits?: number | null;
  gameValueMultiplierBps?: number;
  demandMultiplierBps?: number;
  demandReservations15m?: number;
  isDemoFree: boolean;
  personalOnly?: boolean;
  sharedFree?: boolean;
  communityPublished: boolean;
  rightsStatus?: "pending" | "cleared" | "revoked" | "blocked";
};

export type Host = {
  machineId: string;
  installationId: string;
  name: string;
  hostDisplayName?: string;
  gpu: string;
  ramGb?: number;
  coinPricingMode?: CoinPricingMode;
  sessionPriceCoinUnits?: number;
  pricePerSessionCoinUnits?: number;
  hostEarningsCoinUnitsPerSession?: number;
  potentialHostEarningsCoinUnitsPerSession?: number;
  coinScale?: number;
  /** @deprecated Hourly pricing is no longer used for new sessions. */
  rateCoinUnitsPerHour: number;
  /** @deprecated Hourly pricing is no longer used for new sessions. */
  baseRateCoinUnitsPerHour: number;
  /** @deprecated Hourly pricing is no longer used for new sessions. */
  hardwareBaseCoinUnitsPerHour?: number;
  gameReferencePriceCoinUnits?: number | null;
  surgeCoinUnits?: number;
  hostShareBasisPoints?: number;
  platformFeeBasisPoints?: number;
  potentialHostEarningsCoinUnitsPerHour: number;
  gameValueMultiplierBps?: number;
  demandMultiplierBps?: number;
  demandReservations15m?: number;
  activePlayers: number;
  reliability?: number;
  latencyMs?: number | null;
  connectionQuality?: string;
  personalFree: boolean;
  launchFree?: boolean;
};

export type Session = {
  id: string;
  status: string;
  playerId?: string;
  machineId?: string;
  installationId?: string;
  gameTitle?: string;
  startedAt?: string | null;
  endedAt?: string | null;
  currency?: CoinCurrency;
  reservedCoinUnits?: number;
  chargeCoinUnits?: number | null;
  refundCoinUnits?: number | null;
  hostEarningsCoinUnits?: number | null;
  coinPricingMode?: CoinPricingMode | null;
  sessionPriceCoinUnits?: number | null;
  ownComputerFree?: boolean;
  /** @deprecated Retained for historical session display only. */
  rateCoinUnitsPerHour?: number;
  coinScale?: number;
  // Historical INR fields are present only for legacy cash sessions.
  amountPaise?: number | null;
  durationSeconds?: number | null;
  paymentMode?: string | null;
  prepayCoinUnits?: number;
  refundAmountPaise?: number | null;
  hostEarningsPaise?: number | null;
  reason?: string | null;
};

export type Quote = {
  currency: "COIN";
  coinPricingMode: "fixed_per_session";
  sessionPriceCoinUnits: number;
  amountCoinUnits: number;
  /** @deprecated Fixed session quotes return zero here. */
  rateCoinUnitsPerHour: number;
  /** @deprecated Fixed session quotes return zero here. */
  baseRateCoinUnitsPerHour: number;
  /** @deprecated Fixed session quotes return zero here. */
  hardwareBaseCoinUnitsPerHour: number;
  gameReferencePriceCoinUnits: number | null;
  gameValueMultiplierBps: number;
  demandMultiplierBps: number;
  demandReservations15m: number;
  hostShareBasisPoints: number;
  platformFeeBasisPoints: number;
  minutes: number;
  coinScale: number;
};

export type Machine = {
  id: string;
  name: string;
  publicHostName?: string;
  personalOnly?: boolean;
  gpu: string;
  cpu?: string;
  ramGb?: number;
  bandwidthMbps?: number;
  coinPricingMode?: CoinPricingMode;
  sessionPriceCoinUnits?: number;
  pricePerSessionCoinUnits?: number;
  hostEarningsCoinUnitsPerSession?: number;
  potentialHostEarningsCoinUnitsPerSession?: number;
  /** @deprecated Hourly pricing is no longer used for new sessions. */
  baseRateCoinUnitsPerHour: number;
  hostingEnabled: boolean;
  online: boolean;
  reliability?: number;
  earnedCoinUnits?: number;
  /** @deprecated Hourly pricing is no longer used for new sessions. */
  potentialHostEarningsCoinUnitsPerHour?: number;
  marketActivePlayers?: number;
  currentSession?: { id: string; status: string; gameTitle?: string; startedAt?: string } | null;
};

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      ...init,
      credentials: "include",
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
      cache: "no-store",
    });
  } catch {
    throw new ApiError("Cannot reach P2Playr right now. Check your connection and try again.", 0);
  }
  const raw = await response.text();
  let data: unknown = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      if (!response.ok) throw new ApiError("The service returned an unexpected response.", response.status);
    }
  }
  if (!response.ok) {
    const value = data as { error?: string; message?: string } | null;
    throw new ApiError(value?.message || value?.error || "Something went wrong. Please try again.", response.status);
  }
  return data as T;
}

export function post<T>(path: string, body?: unknown) {
  return api<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
}

export function patch<T>(path: string, body: unknown) {
  return api<T>(path, { method: "PATCH", body: JSON.stringify(body) });
}

export function legacyRupees(paise?: number | null, digits = 0) {
  if (paise === undefined || paise === null) return "—";
  return `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function wsUrl(path: string) {
  const base = new URL(API_URL, window.location.origin);
  const url = new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
