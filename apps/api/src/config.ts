export interface Config {
  port: number;
  databaseUrl: string;
  webOrigin: string;
  secureCookies: boolean;
  mockPayments: boolean;
  freePlayEnabled: boolean;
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
  return {
    port: Number(env.PORT ?? env.API_PORT ?? 4000),
    databaseUrl: env.DATABASE_URL ?? "postgres://p2play:p2play@localhost:5432/p2play",
    webOrigin: env.WEB_ORIGIN ?? "http://localhost:3000",
    secureCookies: env.NODE_ENV === "production",
    mockPayments,
    freePlayEnabled: env.FREE_PLAY_ENABLED === "true",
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
