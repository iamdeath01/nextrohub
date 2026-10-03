import { DEFAULT_COIN_SESSION_PRICE_UNITS, COIN_PRICING_MODE } from "./pricing.js";

export interface Config {
  port: number;
  databaseUrl: string;
  webOrigin: string;
  secureCookies: boolean;
  mockPayments: boolean;
  freePlayEnabled: boolean;
  coinPricingMode: typeof COIN_PRICING_MODE;
  coinSessionPriceUnits: number;
  razorpayKeyId: string;
  razorpayKeySecret: string;
  razorpayWebhookSecret: string;
  adminToken: string;
  stunUrls: string[];
  turnUrls: string[];
  turnSharedSecret: string;
  cloudflareTurnKeyId: string;
  cloudflareTurnToken: string;
  playerReconnectGraceMs: number;
}

function commaList(value: string | undefined, fallback: string[]): string[] {
  return value ? value.split(",").map((item) => item.trim()).filter(Boolean) : fallback;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const mockPayments = env.NODE_ENV !== "production" &&
    (env.MOCK_PAYMENTS === "true" || (env.MOCK_PAYMENTS !== "false" && !env.RAZORPAY_KEY_ID));
  const coinPricingMode = env.COIN_PRICING_MODE ?? COIN_PRICING_MODE;
  if (coinPricingMode !== COIN_PRICING_MODE) {
    throw new Error(`COIN_PRICING_MODE must be ${COIN_PRICING_MODE}`);
  }
  const coinSessionPriceUnits = Number(env.COIN_SESSION_PRICE_UNITS ?? DEFAULT_COIN_SESSION_PRICE_UNITS);
  if (!Number.isSafeInteger(coinSessionPriceUnits) || coinSessionPriceUnits <= 0) {
    throw new Error("COIN_SESSION_PRICE_UNITS must be a positive safe integer");
  }
  return {
    port: Number(env.PORT ?? env.API_PORT ?? 4000),
    databaseUrl: env.DATABASE_URL ?? "postgres://p2play:p2play@localhost:5432/p2play",
    webOrigin: env.WEB_ORIGIN ?? "http://localhost:3000",
    secureCookies: env.NODE_ENV === "production",
    mockPayments,
    // FREE_PLAY_ENABLED is retained only for config compatibility. Shared play
    // always follows the explicit fixed session pricing mode.
    freePlayEnabled: false,
    coinPricingMode,
    coinSessionPriceUnits,
    razorpayKeyId: env.RAZORPAY_KEY_ID ?? "",
    razorpayKeySecret: env.RAZORPAY_KEY_SECRET ?? "",
    razorpayWebhookSecret: env.RAZORPAY_WEBHOOK_SECRET ?? "",
    adminToken: env.ADMIN_TOKEN ?? "",
    stunUrls: commaList(env.STUN_URLS, ["stun:stun.l.google.com:19302"]),
    turnUrls: commaList(env.TURN_URLS, []),
    turnSharedSecret: env.TURN_SHARED_SECRET ?? "",
    cloudflareTurnKeyId: env.CLOUDFLARE_TURN_KEY_ID ?? "",
    cloudflareTurnToken: env.CLOUDFLARE_TURN_API_TOKEN ?? "",
    playerReconnectGraceMs: Math.max(0, Number(env.PLAYER_RECONNECT_GRACE_MS ?? 30_000))
  };
}
