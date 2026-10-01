export const API_URL = (process.env.NEXT_PUBLIC_API_URL || "/api").replace(/\/$/, "");

export type User = {
  id: string;
  name: string;
  email: string;
  role?: string;
};

export type Game = {
  id: string;
  title: string;
  imageUrl?: string | null;
  fromPricePaise: number | null;
  availableHosts: number;
  activePlayers: number;
  surgePaise: number;
  isDemoFree: boolean;
  personalOnly?: boolean;
  sharedFree?: boolean;
};

export type Host = {
  machineId: string;
  installationId: string;
  name: string;
  hostDisplayName?: string;
  gpu: string;
  ramGb?: number;
  pricePerHourPaise: number;
  basePricePerHourPaise: number;
  surgePaise: number;
  potentialHostEarningsPerHourPaise: number;
  activePlayers: number;
  reliability?: number;
  latencyMs?: number | null;
  connectionQuality?: string;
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
  amountPaise?: number | null;
  durationSeconds?: number | null;
  pricePerHourPaise?: number;
  paymentMode?: string | null;
  prepayCoinUnits?: number;
  chargeCoinUnits?: number | null;
  coinScale?: number;
  refundAmountPaise?: number | null;
  hostEarningsPaise?: number | null;
  reason?: string | null;
};

export type Quote = {
  amountPaise: number;
  pricePerHourPaise: number;
  basePricePerHourPaise: number;
  surgePaise: number;
  minutes: number;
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
  basePricePerHourPaise: number;
  hostingEnabled: boolean;
  online: boolean;
  reliability?: number;
  earningsPaise?: number;
  potentialHostEarningsPerHourPaise?: number;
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

export function rupees(paise?: number | null, digits = 0) {
  if (paise === undefined || paise === null) return "—";
  return `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function wsUrl(path: string) {
  const base = new URL(API_URL, window.location.origin);
  const url = new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
