import { randomUUID, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { fileURLToPath } from "node:url";
import type { WebSocket } from "ws";
import { closePool, pool, transaction } from "./db.js";
import type { Config } from "./config.js";
import { AppError, SessionService, publicSession, SESSION_SELECT, type PublicSession } from "./sessions.js";
import { token, tokenHash, passwordHash, verifyPassword } from "./security.js";
import {
  DEFAULT_HOST_RATE_COIN_UNITS_PER_HOUR, HOST_SHARE_BASIS_POINTS,
  MAX_HOST_RATE_COIN_UNITS_PER_HOUR, MIN_HOST_RATE_COIN_UNITS_PER_HOUR,
  PLATFORM_FEE_BASIS_POINTS, COIN_PRICING_MODE
} from "./pricing.js";
import { iceServers } from "./rtc.js";
import { isCapturedPayment } from "./payments.js";
import { isInitMediaSegment, isKeyframeMediaSegment } from "./relay-media.js";
import { RelayInputBudget } from "./relayInputBudget.js";
import { registerHostSignin } from "./host-signin.js";
import { COIN_DISPLAY_SCALE, ownerSignupCoinBonusUnits, STARTER_COIN_UNITS, validCoinUnits } from "./coins.js";
import { issueCoinAllocation } from "./coin-issuance.js";
import { PAID_COIN_DEMAND_PREDICATE } from "./demand.js";
import { API_VERSION, PROTOCOL_MAJOR, apiBuildId, isCompatibleProtocolMajor, protocolMismatchMessage } from "./build-info.js";
import { safeErrorMetadata } from "./safe-error.js";
import { classifyGameplayMode, isOfflineGame, offlinePlayableError, onlineOnlyError } from "./gameplay-policy.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LIVE_STATUSES = ["reserved", "payment_confirmed", "host_connected", "game_launched", "player_connected", "active"];
const AUTH_SESSION_TTL_DAYS = 365;
const AUTH_SESSION_RENEWAL_THRESHOLD_DAYS = 335;
const AUTH_SESSION_TTL_SECONDS = AUTH_SESSION_TTL_DAYS * 86_400;

function publicHostLabel(value: string | null | undefined): string | null {
  return value?.replace(/^NextroHub(?=$|[\s:·#-])/i, "P2Playr") ?? null;
}

function bodyObject(request: FastifyRequest): Record<string, unknown> {
  if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) throw new AppError(400, "JSON object required");
  return request.body as Record<string, unknown>;
}
function nonempty(value: unknown, field: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new AppError(400, `${field} is required`);
  return value.trim();
}
function uuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new AppError(400, `Invalid ${field}`);
  return value;
}
function int(value: unknown, field: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new AppError(400, `Invalid ${field}`);
  return value as number;
}
function optionalInt(value: unknown, field: string, min: number, max: number): number | null {
  return value === undefined || value === null ? null : int(value, field, min, max);
}
function hostRateFromBody(body: Record<string, unknown>, fallback = DEFAULT_HOST_RATE_COIN_UNITS_PER_HOUR): number {
  const canonical = body.baseRateCoinUnitsPerHour;
  const legacy = body.basePricePerHourPaise;
  if (canonical !== undefined && legacy !== undefined) throw new AppError(400, "Send only baseRateCoinUnitsPerHour");
  if (canonical !== undefined) return int(canonical, "baseRateCoinUnitsPerHour", MIN_HOST_RATE_COIN_UNITS_PER_HOUR, MAX_HOST_RATE_COIN_UNITS_PER_HOUR);
  // Old host dashboards used this paise-shaped integer for coin centiunits.
  if (legacy !== undefined) return int(legacy, "basePricePerHourPaise", MIN_HOST_RATE_COIN_UNITS_PER_HOUR, MAX_HOST_RATE_COIN_UNITS_PER_HOUR);
  return fallback;
}
function machinePublic(row: Record<string, any>, freePlayEnabled = false) {
  return {
    id: row.id, name: publicHostLabel(row.name), publicHostName: publicHostLabel(row.public_host_name), gpu: row.gpu, cpu: row.cpu, ramGb: row.ram_gb,
    bandwidthMbps: row.bandwidth_mbps, currency: "COIN", coinScale: COIN_DISPLAY_SCALE,
    baseRateCoinUnitsPerHour: Number(row.base_rate_coin_units_per_hour ?? DEFAULT_HOST_RATE_COIN_UNITS_PER_HOUR),
    hostingEnabled: row.hosting_enabled, personalOnly: Boolean(row.personal_only),
    online: Boolean(row.last_seen && Date.now() - new Date(row.last_seen).getTime() < 30_000),
    reliability: Number(row.reliability),
    coinPricingMode: COIN_PRICING_MODE,
    potentialHostEarningsCoinUnitsPerSession: freePlayEnabled ? 0 : Number(row.potential_host_earnings_coin_units_per_session ?? 0),
    currentSession: row.current_session_id ? { id: row.current_session_id, status: row.current_session_status,
      gameTitle: row.current_game_title, startedAt: row.current_session_started_at?.toISOString() ?? null } : null,
    legacyCashEarningsPaise: Number(row.earnings_paise ?? 0),
    marketActivePlayers: Number(row.market_active_players ?? 0)
  };
}
function gamePublic(row: Record<string, any>, freePlayEnabled = false) {
  const sessionPrice = row.session_price_coin_units === null || row.session_price_coin_units === undefined
    ? null : Number(row.session_price_coin_units);
  return { id: row.id, title: row.title, imageUrl: row.image_url,
    currency: "COIN", coinScale: COIN_DISPLAY_SCALE, coinPricingMode: COIN_PRICING_MODE,
    sessionPriceCoinUnits: freePlayEnabled ? 0 : sessionPrice,
    fromPriceCoinUnits: 0,
    baseRateCoinUnitsPerHour: 0,
    availableHosts: Number(row.available_hosts), activePlayers: Number(row.active_players ?? 0),
    surgeCoinUnits: 0,
    gameReferencePriceCoinUnits: freePlayEnabled ? 0 : row.reference_price_coin_units === null || row.reference_price_coin_units === undefined ? null : Number(row.reference_price_coin_units),
    gameReferencePriceStatus: row.reference_price_status ?? "none",
    gameValueMultiplierBps: freePlayEnabled ? 10000 : Number(row.game_value_multiplier_bps ?? 10000),
    demandMultiplierBps: freePlayEnabled ? 10000 : Number(row.demand_multiplier_bps ?? 10000),
    demandReservations15m: freePlayEnabled ? 0 : Number(row.demand_reservations_15m ?? 0),
    isDemoFree: freePlayEnabled || sessionPrice === 0 || (sessionPrice === null && Boolean(row.is_demo_free)),
    personalOnly: Boolean(row.personal_only), sharedFree: Boolean(row.shared_free),
    communityPublished: Boolean(row.community_published),
    gameplayMode: row.gameplay_mode ?? "unknown", libraryHidden: Boolean(row.library_hidden),
    ...(row.rights_status === undefined ? {} : { rightsStatus: row.rights_status }) };
}

interface User { id: string; name: string; email: string; role: string; }
export function userPublic(row: Record<string, any>): User {
  return { id: row.id, name: publicHostLabel(row.name) ?? row.name, email: row.email, role: row.role };
}

function setAuthSessionCookie(reply: any, sessionToken: string, config: Config): void {
  reply.setCookie("p2play_session", sessionToken, {
    path: "/", httpOnly: true, sameSite: "lax", secure: config.secureCookies,
    maxAge: AUTH_SESSION_TTL_SECONDS
  });
}

export async function buildServer(config: Config) {
  const app = Fastify({ logger: { redact: ["req.url", "req.headers.authorization", "req.headers.cookie"] },
    bodyLimit: 128 * 1024, trustProxy: process.env.TRUST_PROXY === "true" });
  const sessions = new SessionService(config);
  const hostSockets = new Map<string, WebSocket>();
  const playerSockets = new Map<string, WebSocket>();
  const relayHostSockets = new Map<string, WebSocket>();
  const relayPlayerSockets = new Map<string, WebSocket>();
  const hostBuilds = new Map<string, { version: string; buildId: string; protocolMajor: number; seenAt: number }>();
  const runtimeVersion = (machineId: string) => {
    const host = hostBuilds.get(machineId);
    const recentHost = host && Date.now() - host.seenAt < 15_000 ? host : null;
    return { apiVersion: API_VERSION, apiBuildId: apiBuildId(), apiProtocolMajor: PROTOCOL_MAJOR,
      hostBuildVersion: recentHost?.version ?? "legacy/unknown",
      hostBuildId: recentHost?.buildId ?? "unknown", hostProtocolMajor: recentHost?.protocolMajor ?? null };
  };
  const relayPlayerProfiles = new Map<string, "phone" | "pc">();
  const relayInitSegments = new Map<string, Buffer>();
  const relayBackpressured = new Set<string>();
  const relayDroppedSegments = new Map<string, number>();
  const playerDisconnectTimers = new Map<string, NodeJS.Timeout>();

  await app.register(cors, { origin: config.webOrigin, credentials: true });
  await app.register(cookie);
  await app.register(rateLimit, { max: 180, timeWindow: "1 minute" });
  await app.register(websocket, { options: { maxPayload: 256 * 1024 } });
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-Frame-Options", "DENY");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
    if (config.secureCookies) reply.header("Strict-Transport-Security", "max-age=31536000");
    return payload;
  });
  app.addHook("onRequest", async (request) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method) && request.headers.origin &&
      request.headers.origin !== config.webOrigin) throw new AppError(403, "Request origin denied");
  });

  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as FastifyRequest & { rawBody?: Buffer }).rawBody = body as Buffer;
    try { done(null, JSON.parse((body as Buffer).toString("utf8"))); }
    catch { done(new AppError(400, "Malformed JSON"), undefined); }
  });

  app.setErrorHandler((error, _request, reply) => {
    const code = error instanceof AppError ? error.statusCode :
      (error && typeof error === "object" && "statusCode" in error ? Number(error.statusCode) : 500);
    if (code >= 500) app.log.error({ ...safeErrorMetadata(error), statusCode: code }, "Request failed");
    reply.code(code).send({ error: code >= 500 ? "Internal server error" : error instanceof Error ? error.message : "Request failed" });
  });

  async function currentUser(request: FastifyRequest): Promise<User | null> {
    const sessionToken = request.cookies?.p2play_session;
    if (!sessionToken) return null;
    const found = await pool.query(`SELECT u.id,u.name,u.email,u.role,a.expires_at FROM auth_sessions a
      JOIN users u ON u.id=a.user_id WHERE a.token_hash=$1 AND a.expires_at>now()`, [tokenHash(sessionToken)]);
    return found.rows[0] ? userPublic(found.rows[0]) : null;
  }
  async function requireUser(request: FastifyRequest): Promise<User> {
    const user = await currentUser(request);
    if (!user) throw new AppError(401, "Sign in required");
    return user;
  }
  registerHostSignin(app, requireUser, (id) => hostSockets.get(id)?.close(1008, "Host signed in again"));
  async function agentMachine(request: FastifyRequest, machineId: string): Promise<boolean> {
    const bearer = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (typeof bearer !== "string" || !bearer) return false;
    const found = await pool.query("SELECT id FROM machines WHERE id=$1 AND agent_token_hash=$2", [machineId, tokenHash(bearer)]);
    return Boolean(found.rowCount);
  }
  async function requireMachineAccess(request: FastifyRequest, machineId: string): Promise<void> {
    if (await agentMachine(request, machineId)) return;
    const user = await currentUser(request);
    if (!user) throw new AppError(401, "Host authentication required");
    const found = await pool.query("SELECT id FROM machines WHERE id=$1 AND owner_id=$2", [machineId, user.id]);
    if (!found.rowCount) throw new AppError(403, "Machine does not belong to this account");
  }
  async function requireSessionAccess(request: FastifyRequest, sessionId: string): Promise<{ session: PublicSession; role: "player" | "host" }> {
    const session = await sessions.get(sessionId);
    if (!session) throw new AppError(404, "Session not found");
    const user = await currentUser(request);
    if (user?.id === session.playerId) return { session, role: "player" };
    const owner = user && await pool.query("SELECT id FROM machines WHERE id=$1 AND owner_id=$2", [session.machineId, user.id]);
    if (owner?.rowCount || await agentMachine(request, session.machineId)) return { session, role: "host" };
    throw new AppError(403, "Session access denied");
  }
  function send(socket: WebSocket | undefined, message: unknown) {
    if (socket?.readyState === 1) socket.send(JSON.stringify(message));
  }
  sessions.onChanged = (session) => {
    const message = { type: "session_status", sessionId: session.id, payload: { status: session.status,
      activeAt: session.activeAt, startedAt: session.startedAt, playbackReadyAt: session.playbackReadyAt,
      endedAt: session.endedAt, endReason: session.endReason,
      chargeAmountPaise: session.chargeAmountPaise, refundAmountPaise: session.refundAmountPaise,
      ...runtimeVersion(session.machineId) } };
    send(hostSockets.get(session.machineId), message);
    send(playerSockets.get(session.id), message);
    send(relayPlayerSockets.get(session.id), message);
    if (session.status === "game_launched" && relayPlayerSockets.has(session.id)) {
      send(hostSockets.get(session.machineId), { type: "relay_start", sessionId: session.id,
        payload: { streamProfile: relayPlayerProfiles.get(session.id) ?? "pc" } });
    }
    if (["usage_finalized", "settled", "failed"].includes(session.status)) {
      const stop = { type: "stop", sessionId: session.id, payload: { reason: session.endReason ?? "ended" } };
      send(hostSockets.get(session.machineId), stop);
      send(playerSockets.get(session.id), stop);
    }
  };
  sessions.onStart = (session) => {
    void iceServers(config, session.machineId).then((servers) => {
      send(hostSockets.get(session.machineId), { type: "session_start", sessionId: session.id,
        payload: { installationId: session.installationId, iceServers: servers, personalOnly: session.personalOnly,
          hostApprovedProfile: session.communityPublished,
          ...runtimeVersion(session.machineId) } });
    }).catch(async (error) => {
      app.log.error(safeErrorMetadata(error), "Could not prepare WebRTC relay credentials");
      try { await sessions.end(session.id, "connection_failed"); }
      catch (endError) { app.log.error(safeErrorMetadata(endError), "Could not close session after relay failure"); }
    });
  };

  app.get("/health", async () => ({ ok: true }));
  app.get("/ready", async () => { await pool.query("SELECT 1"); return { ok: true }; });
  app.get("/platform/config", async () => ({
    currency: "COIN",
    coinScale: COIN_DISPLAY_SCALE,
    coinsEnabled: true,
    freePlayEnabled: false,
    coinPricingMode: config.coinPricingMode,
    sessionPriceCoinUnits: config.coinSessionPriceUnits,
    cashCheckoutEnabled: false,
    starterCoinUnits: STARTER_COIN_UNITS,
    starterInviteRequired: false,
    gameplayMode: "offline",
    sharedDesktop: true,
    independentDesktop: false,
    hostShareBasisPoints: HOST_SHARE_BASIS_POINTS,
    platformFeeBasisPoints: PLATFORM_FEE_BASIS_POINTS
  }));
  app.get("/version", async () => ({ service: "p2playr-api", version: API_VERSION,
    buildId: apiBuildId(), protocolMajor: PROTOCOL_MAJOR }));

  app.post("/auth/register", { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } }, async (request, reply) => {
    const body = bodyObject(request);
    const name = nonempty(body.name, "name", 80);
    const email = nonempty(body.email, "email", 254).toLowerCase();
    const password = nonempty(body.password, "password", 128);
    if (!EMAIL.test(email) || password.length < 10) throw new AppError(400, "Use a valid email and a password of at least 10 characters");
    const id = randomUUID();
    const recoveryCode = token();
    const sessionToken = token();
    try {
      const passwordDigest = await passwordHash(password);
      await transaction(async (client) => {
        await client.query("INSERT INTO users(id,name,email,password_hash,recovery_code_hash,recovery_code_issued_at) VALUES($1,$2,$3,$4,$5,now())",
          [id, name, email, passwordDigest, tokenHash(recoveryCode)]);
        await issueCoinAllocation(client, {
          recipientId: id,
          units: STARTER_COIN_UNITS,
          reason: "Automatic signup starter coins",
          source: "signup",
          idempotencyKey: `signup-starter-v1:${id}`,
          actorTokenHash: tokenHash("system:signup-starter-v1")
        });
        const ownerBonusUnits = ownerSignupCoinBonusUnits(email);
        if (ownerBonusUnits > 0) {
          await issueCoinAllocation(client, {
            recipientId: id,
            units: ownerBonusUnits,
            reason: "Owner launch coin allocation",
            source: "operator",
            idempotencyKey: `owner-launch-v1:${id}`,
            actorTokenHash: tokenHash("system:owner-launch-v1")
          });
        }
        await client.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+($3::integer * interval '1 day'))",
          [tokenHash(sessionToken), id, AUTH_SESSION_TTL_DAYS]);
      });
    } catch (error: any) {
      if (error.code === "23505") throw new AppError(409, "Email is already registered");
      throw error;
    }
    setAuthSessionCookie(reply, sessionToken, config);
    reply.code(201);
    return { user: userPublic({ id, name, email, role: "user" }), recoveryCode };
  });
  app.post("/auth/login", { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } }, async (request, reply) => {
    const body = bodyObject(request);
    const email = nonempty(body.email, "email", 254).toLowerCase();
    const password = nonempty(body.password, "password", 128);
    const sessionToken = token();
    const user = await transaction(async (client) => {
      const found = await client.query("SELECT * FROM users WHERE email=$1 FOR UPDATE /* auth-login-lock */", [email]);
      const candidate = found.rows[0];
      if (!candidate || !await verifyPassword(password, candidate.password_hash)) throw new AppError(401, "Invalid email or password");
      await client.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+($3::integer * interval '1 day'))",
        [tokenHash(sessionToken), candidate.id, AUTH_SESSION_TTL_DAYS]);
      return userPublic(candidate);
    });
    setAuthSessionCookie(reply, sessionToken, config);
    return { user };
  });
  app.post("/auth/logout", async (request, reply) => {
    const sessionToken = request.cookies?.p2play_session;
    const user = await currentUser(request);
    if (user) {
      const live = await pool.query("SELECT id FROM sessions WHERE player_id=$1 AND status=ANY($2::text[]) ORDER BY created_at", [user.id, LIVE_STATUSES]);
      for (const row of live.rows) {
        try { await sessions.end(row.id, "player_end"); }
        catch (error) { app.log.error({ ...safeErrorMetadata(error), sessionId: row.id, playerId: user.id }, "Could not finalize player session during logout"); }
      }
    }
    if (sessionToken) await pool.query("DELETE FROM auth_sessions WHERE token_hash=$1", [tokenHash(sessionToken)]);
    reply.clearCookie("p2play_session", { path: "/" });
    return { ok: true };
  });
  app.post("/auth/recovery-code/rotate", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request) => {
    const user = await requireUser(request);
    const body = bodyObject(request);
    const currentPassword = nonempty(body.currentPassword, "currentPassword", 128);
    const recoveryCode = token();
    await transaction(async (client) => {
      const found = await client.query("SELECT password_hash FROM users WHERE id=$1 FOR UPDATE", [user.id]);
      if (!found.rowCount || !await verifyPassword(currentPassword, found.rows[0].password_hash)) {
        throw new AppError(401, "Current password is incorrect");
      }
      const sessionToken = request.cookies?.p2play_session;
      if (!sessionToken) throw new AppError(401, "Sign in again to rotate your recovery code");
      const session = await client.query("SELECT 1 FROM auth_sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>now()",
        [tokenHash(sessionToken), user.id]);
      if (!session.rowCount) throw new AppError(401, "Sign in again to rotate your recovery code");
      await client.query("UPDATE users SET recovery_code_hash=$2,recovery_code_issued_at=now() WHERE id=$1",
        [user.id, tokenHash(recoveryCode)]);
    });
    return { recoveryCode };
  });
  app.post("/auth/recover", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const body = bodyObject(request);
    const email = nonempty(body.email, "email", 254).toLowerCase();
    const recoveryCode = nonempty(body.recoveryCode, "recoveryCode", 64);
    const newPassword = nonempty(body.newPassword, "newPassword", 128);
    if (!EMAIL.test(email) || newPassword.length < 10 || !/^[A-Za-z0-9_-]{43}$/.test(recoveryCode)) {
      throw new AppError(400, "Recovery details could not be accepted");
    }
    const passwordDigest = await passwordHash(newPassword);
    const nextRecoveryCode = token();
    const authToken = token();
    const recovered = await transaction(async (client) => {
      const found = await client.query("SELECT id,name,email,role,recovery_code_hash FROM users WHERE email=$1 FOR UPDATE /* auth-recover-lock */", [email]);
      const userRow = found.rows[0];
      const suppliedHash = Buffer.from(tokenHash(recoveryCode), "hex");
      const storedHash = userRow?.recovery_code_hash ? Buffer.from(userRow.recovery_code_hash, "hex") : Buffer.alloc(0);
      if (!userRow || storedHash.length !== suppliedHash.length || !timingSafeEqual(storedHash, suppliedHash)) {
        throw new AppError(400, "Recovery details could not be accepted");
      }
      const live = await client.query("SELECT id FROM sessions WHERE player_id=$1 AND status=ANY($2::text[]) ORDER BY created_at",
        [userRow.id, LIVE_STATUSES]);
      await client.query("UPDATE users SET password_hash=$2,recovery_code_hash=$3,recovery_code_issued_at=now() WHERE id=$1",
        [userRow.id, passwordDigest, tokenHash(nextRecoveryCode)]);
      await client.query("DELETE FROM auth_sessions WHERE user_id=$1", [userRow.id]);
      await client.query("INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+($3::integer * interval '1 day'))",
        [tokenHash(authToken), userRow.id, AUTH_SESSION_TTL_DAYS]);
      return { user: userPublic(userRow), liveSessionIds: live.rows.map((row) => row.id as string) };
    });
    for (const sessionId of recovered.liveSessionIds) {
      try { await sessions.end(sessionId, "player_end"); }
      catch (error) { app.log.error({ ...safeErrorMetadata(error), sessionId, playerId: recovered.user.id }, "Could not finalize player session after account recovery"); }
    }
    setAuthSessionCookie(reply, authToken, config);
    return { user: recovered.user, recoveryCode: nextRecoveryCode };
  });
  app.get("/auth/me", async (request, reply) => {
    const user = await currentUser(request);
    const sessionToken = request.cookies?.p2play_session;
    if (user && sessionToken) {
      const renewed = await pool.query(`UPDATE auth_sessions SET expires_at=now()+($3::integer * interval '1 day')
        WHERE token_hash=$1 AND user_id=$2 AND expires_at>now()
          AND expires_at<now()+($4::integer * interval '1 day') RETURNING token_hash`,
        [tokenHash(sessionToken), user.id, AUTH_SESSION_TTL_DAYS, AUTH_SESSION_RENEWAL_THRESHOLD_DAYS]);
      if (renewed.rowCount) setAuthSessionCookie(reply, sessionToken, config);
    }
    return { user };
  });

  app.get("/coins/wallet", async (request) => {
    const user = await requireUser(request);
    const [balance, earned, ledger] = await Promise.all([
      pool.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [user.id]),
      pool.query("SELECT coalesce(sum(delta),0)::bigint AS total FROM coin_ledger WHERE user_id=$1 AND kind='session_earn'", [user.id]),
      pool.query(`SELECT l.id,l.delta,l.kind,l.session_id,l.transfer_id,l.grant_id,l.created_at,g.reason AS grant_reason,
        CASE WHEN t.sender_id=l.user_id THEN recipient.name ELSE sender.name END AS counterparty_name
        FROM coin_ledger l LEFT JOIN coin_transfers t ON t.id=l.transfer_id
        LEFT JOIN coin_grants g ON g.id=l.grant_id
        LEFT JOIN users sender ON sender.id=t.sender_id LEFT JOIN users recipient ON recipient.id=t.recipient_id
        WHERE l.user_id=$1 ORDER BY l.created_at DESC,l.id DESC LIMIT 100`, [user.id])
    ]);
    const [invites, claims] = await Promise.all([
      pool.query(`SELECT EXISTS(SELECT 1 FROM coin_invites WHERE invitee_email=$1 AND claimed_by IS NULL
        AND revoked_at IS NULL AND expires_at>now()) AS eligible`, [user.email.toLowerCase()]),
      pool.query("SELECT EXISTS(SELECT 1 FROM coin_invites WHERE claimed_by=$1) AS claimed", [user.id])
    ]);
    const balanceUnits = Number(balance.rows[0].balance);
    if (!Number.isSafeInteger(balanceUnits) || balanceUnits < 0) throw new Error("Coin ledger balance invariant violated");
    const totalEarnedUnits = Number(earned.rows[0].total);
    if (!Number.isSafeInteger(totalEarnedUnits) || totalEarnedUnits < 0) throw new Error("Coin ledger earnings invariant violated");
    const entries = ledger.rows.map((row) => ({ id: row.id, amountCoinUnits: Number(row.delta), amountUnits: Number(row.delta),
      kind: row.kind, currency: "COIN" as const, coinScale: COIN_DISPLAY_SCALE, sessionId: row.session_id,
      counterpartyName: row.counterparty_name ?? null, reason: row.grant_reason ?? null, createdAt: row.created_at.toISOString() }));
    return { currency: "COIN", balanceCoinUnits: balanceUnits, earnedCoinUnits: totalEarnedUnits, coinScale: COIN_DISPLAY_SCALE,
      inviteClaim: { eligible: Boolean(invites.rows[0].eligible), claimed: Boolean(claims.rows[0].claimed),
        inviteRequired: false, starterCoinUnits: STARTER_COIN_UNITS },
      balanceUnits, totalEarnedUnits, scale: COIN_DISPLAY_SCALE, ledger: entries };
  });

  app.post("/coins/transfer", { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } }, async (request) => {
    const user = await requireUser(request);
    const body = bodyObject(request);
    const recipient = nonempty(body.recipient, "recipient", 254);
    const recipientIsId = UUID.test(recipient);
    const recipientRow = await pool.query(recipientIsId
      ? "SELECT id FROM users WHERE id=$1" : "SELECT id FROM users WHERE email=lower($1)", [recipient]);
    if (!recipientRow.rowCount) throw new AppError(404, "Recipient account not found");
    const recipientId = recipientRow.rows[0].id as string;
    if (recipientId === user.id) throw new AppError(400, "You cannot transfer coins to yourself");
    const amountUnits = body.amountCoinUnits ?? body.amountUnits;
    if (body.amountCoinUnits !== undefined && body.amountUnits !== undefined) throw new AppError(400, "Send only amountCoinUnits");
    if (!validCoinUnits(amountUnits)) throw new AppError(400, "Invalid amountCoinUnits");
    const idempotencyKey = uuid(body.idempotencyKey, "idempotency key");
    const transferId = randomUUID();
    const result = await transaction(async (client) => {
      const lockedUsers = await client.query("SELECT id FROM users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [[user.id, recipientId]]);
      if (lockedUsers.rowCount !== 2) throw new AppError(404, "Recipient account not found");
      const existing = await client.query("SELECT id,recipient_id,amount FROM coin_transfers WHERE sender_id=$1 AND idempotency_key=$2", [user.id, idempotencyKey]);
      if (existing.rowCount) {
        const row = existing.rows[0];
        if (row.recipient_id !== recipientId || Number(row.amount) !== amountUnits) throw new AppError(409, "Idempotency key was already used for a different transfer");
        const current = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [user.id]);
        return { transferId: row.id as string, balanceUnits: Number(current.rows[0].balance) };
      }
      const balance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [user.id]);
      const current = Number(balance.rows[0].balance);
      if (!Number.isSafeInteger(current) || current < amountUnits) throw new AppError(402, "Not enough coins to transfer");
      const recipientBalance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [recipientId]);
      const recipientCurrent = Number(recipientBalance.rows[0].balance);
      if (!Number.isSafeInteger(recipientCurrent) || recipientCurrent > Number.MAX_SAFE_INTEGER - amountUnits) {
        throw new AppError(409, "Recipient balance cannot accept this transfer");
      }
      await client.query("INSERT INTO coin_transfers(id,sender_id,recipient_id,amount,idempotency_key) VALUES($1,$2,$3,$4,$5)",
        [transferId, user.id, recipientId, amountUnits, idempotencyKey]);
      await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,transfer_id) VALUES
        ($1,$2,$3,'transfer_sent',$5),($4,$6,$7,'transfer_received',$5)`,
        [randomUUID(), user.id, -amountUnits, randomUUID(), transferId, recipientId, amountUnits]);
      return { transferId, balanceUnits: current - amountUnits };
    });
    return { ...result, balanceCoinUnits: result.balanceUnits, amountCoinUnits: amountUnits,
      currency: "COIN", coinScale: COIN_DISPLAY_SCALE, scale: COIN_DISPLAY_SCALE };
  });

  app.get("/games", async () => {
    const result = await pool.query(`SELECT g.id,g.title,g.image_url,g.is_demo_free,g.personal_only,
      g.reference_price_coin_units,g.gameplay_mode,g.library_hidden,g.community_published,
      CASE WHEN g.rights_status='cleared' THEN g.shared_free ELSE false END AS shared_free,g.rights_status,
      g.reference_price_status,
      count(DISTINCT m.id) FILTER (WHERE i.enabled AND m.hosting_enabled AND m.last_seen>now()-interval '30 seconds'
        AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.machine_id=m.id
          AND s.status=ANY($1::text[])))::integer AS available_hosts,
      min(m.base_rate_coin_units_per_hour) FILTER (WHERE i.enabled AND m.hosting_enabled
        AND m.last_seen>now()-interval '30 seconds'
        AND NOT EXISTS(SELECT 1 FROM sessions sy WHERE sy.machine_id=m.id AND sy.status=ANY($1::text[]))) AS base_rate_coin_units_per_hour,
      (SELECT count(*)::integer FROM sessions sx WHERE sx.game_id=g.id AND sx.status='active') AS active_players,
      0 AS from_price_coin_units,0 AS surge_coin_units,10000 AS game_value_multiplier_bps,
      10000 AS demand_multiplier_bps,0 AS demand_reservations_15m
      FROM games g LEFT JOIN installations i ON i.game_id=g.id
      LEFT JOIN machines m ON m.id=i.machine_id AND
        ((NOT g.personal_only AND NOT m.personal_only) OR (g.shared_free AND m.owner_id=g.created_by)
          OR (g.personal_only AND g.community_published AND m.owner_id=g.created_by))
      WHERE g.gameplay_mode='offline' AND NOT g.library_hidden
        AND ((g.rights_status='cleared' AND NOT g.personal_only)
          OR (g.rights_status='cleared' AND g.personal_only AND g.shared_free)
          OR (g.personal_only AND g.community_published AND g.rights_status NOT IN ('revoked','blocked')))
      GROUP BY g.id
      HAVING g.id<>$2 AND count(DISTINCT m.id) FILTER (WHERE i.enabled AND m.hosting_enabled
        AND m.last_seen>now()-interval '30 seconds'
        AND NOT EXISTS(SELECT 1 FROM sessions sc WHERE sc.machine_id=m.id
          AND sc.status=ANY($1::text[])))>0
      ORDER BY available_hosts DESC,g.title`,
      [LIVE_STATUSES, "00000000-0000-4000-8000-000000000001"]);
    const demand = await pool.query(`SELECT s.game_id,count(*)::integer AS n FROM sessions s
      JOIN payment_orders o ON o.session_id=s.id WHERE s.created_at>now()-interval '15 minutes'
      AND o.provider='coins' AND ${PAID_COIN_DEMAND_PREDICATE} GROUP BY s.game_id`);
    const demandByGame = new Map<string, number>(demand.rows.map((row) => [row.game_id, row.n]));
    return { games: result.rows.map((row) => {
      const demandCount = demandByGame.get(row.id) ?? 0;
      const price = Number(row.available_hosts) > 0 ? config.coinSessionPriceUnits : null;
      return gamePublic({ ...row, is_demo_free: false, from_price_coin_units: price,
        session_price_coin_units: price, surge_coin_units: 0,
        base_rate_coin_units_per_hour: 0, game_value_multiplier_bps: 10000,
        demand_multiplier_bps: 10000, demand_reservations_15m: demandCount }, config.freePlayEnabled);
    }) };
  });
  app.get("/me/games", async (request) => {
    const user = await requireUser(request);
    const query = request.query as Record<string, unknown>;
    const includePending = query.includePending === "1" || query.includePending === true;
    const includeHidden = query.includeHidden === "1" || query.includeHidden === true;
    const result = await pool.query(`SELECT g.id,g.title,g.image_url,g.is_demo_free,g.personal_only,
      g.gameplay_mode,g.library_hidden,g.community_published,
      CASE WHEN g.rights_status='cleared' THEN g.shared_free ELSE false END AS shared_free,g.rights_status,
      g.reference_price_status,
      coalesce(jsonb_agg(DISTINCT jsonb_build_object('id',m.id,'name',m.name))
        FILTER (WHERE m.id IS NOT NULL),'[]'::jsonb) AS installed_machines,
      count(i.id) FILTER (WHERE g.gameplay_mode='offline' AND i.enabled AND m.hosting_enabled AND m.last_seen>now()-interval '30 seconds'
        AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.machine_id=m.id AND s.status=ANY($2::text[])))::integer AS available_hosts,
      0 AS from_price_coin_units,0 AS base_rate_coin_units_per_hour,0 AS active_players,0 AS surge_coin_units,
      10000 AS game_value_multiplier_bps,10000 AS demand_multiplier_bps,0 AS demand_reservations_15m,
      g.reference_price_coin_units
      FROM games g LEFT JOIN installations i ON i.game_id=g.id
      LEFT JOIN machines m ON m.id=i.machine_id AND m.owner_id=$1
      WHERE g.personal_only AND g.created_by=$1
        AND (g.gameplay_mode='offline' OR ($3::boolean AND g.gameplay_mode='unknown')
          OR ($4::boolean AND g.gameplay_mode='online'))
        AND ($4::boolean OR NOT g.library_hidden)
      GROUP BY g.id ORDER BY g.created_at DESC`,
      [user.id, LIVE_STATUSES, includePending, includeHidden]);
    return { games: result.rows.map((row) => ({ ...gamePublic({ ...row, session_price_coin_units: 0 }, config.freePlayEnabled), installedMachines: row.installed_machines })) };
  });
  app.post("/me/games", async (request, reply) => {
    const user = await requireUser(request);
    const body = bodyObject(request);
    const title = nonempty(body.title, "title", 160);
    if (body.offlinePlayable !== undefined && typeof body.offlinePlayable !== "boolean") {
      throw new AppError(400, "offlinePlayable must be boolean");
    }
    const gameplayMode = classifyGameplayMode(title, body.offlinePlayable === true);
    if (body.offlinePlayable === true && gameplayMode === "online") throw new AppError(409, onlineOnlyError());
    try {
      const result = await pool.query(`INSERT INTO games(id,title,created_by,personal_only,is_demo_free,gameplay_mode)
        VALUES($1,$2,$3,true,true,$4) RETURNING id,title,gameplay_mode,community_published`, [randomUUID(), title, user.id, gameplayMode]);
      reply.code(201);
      return { game: gamePublic({ id: result.rows[0].id, title, image_url: null, personal_only: true,
        is_demo_free: true, gameplay_mode: result.rows[0].gameplay_mode, library_hidden: false,
        community_published: result.rows[0].community_published,
        from_price_coin_units: 0, session_price_coin_units: 0, base_rate_coin_units_per_hour: 0,
        available_hosts: 0, active_players: 0, surge_coin_units: 0 }, config.freePlayEnabled) };
    } catch (error: any) {
      if (error.code === "23505") throw new AppError(409, "This game is already in your private library");
      throw error;
    }
  });
  app.patch<{ Params: { gameId: string } }>("/me/games/:gameId", async (request) => {
    const user = await requireUser(request);
    const gameId = uuid(request.params.gameId, "game ID");
    const body = bodyObject(request);
    for (const key of ["sharedFree", "offlinePlayable", "libraryHidden", "communityPublished"]) {
      if (body[key] !== undefined && typeof body[key] !== "boolean") throw new AppError(400, `${key} must be boolean`);
    }
    if (!["sharedFree", "offlinePlayable", "libraryHidden", "communityPublished"].some((key) => body[key] !== undefined)) {
      throw new AppError(400, "Provide sharedFree, offlinePlayable, libraryHidden, or communityPublished");
    }
    const updated = await transaction(async (client) => {
      const candidate = await client.query(`SELECT title,rights_status,gameplay_mode,library_hidden,
          shared_free,community_published
        FROM games WHERE id=$1 AND created_by=$2 AND personal_only AND is_demo_free FOR UPDATE`, [gameId, user.id]);
      if (!candidate.rowCount) throw new AppError(404, "Game not found");
      const current = candidate.rows[0];
      const gameplayMode = body.offlinePlayable === undefined ? current.gameplay_mode :
        classifyGameplayMode(current.title, body.offlinePlayable === true);
      if (body.offlinePlayable === true && gameplayMode === "online") throw new AppError(409, onlineOnlyError());
      const libraryHidden = body.libraryHidden === undefined ? Boolean(current.library_hidden) : body.libraryHidden;
      const communityPublished = body.communityPublished === undefined ? Boolean(current.community_published) : body.communityPublished;
      if (communityPublished && !isOfflineGame(gameplayMode)) {
        throw new AppError(409, "Confirm offline play before publishing this title to the community");
      }
      if (body.communityPublished === true && libraryHidden) {
        throw new AppError(409, "Restore this title to your library before publishing it");
      }
      if (body.communityPublished === true && ["revoked", "blocked"].includes(current.rights_status)) {
        throw new AppError(409, "This title is blocked from community play");
      }
      if (body.sharedFree === true) {
        if (!isOfflineGame(gameplayMode)) throw new AppError(409, "Confirm offline play before sharing this title");
        if (current.rights_status !== "cleared") throw new AppError(409, "A title must be rights-cleared before it can be shared");
      }
      if (body.communityPublished === true) {
        const validated = await client.query(`SELECT 1 FROM installations i JOIN machines m ON m.id=i.machine_id
          WHERE i.game_id=$1 AND i.enabled AND m.owner_id=$2 LIMIT 1`, [gameId, user.id]);
        if (!validated.rowCount) {
          throw new AppError(409, "Enable a validated installation on your PC before publishing this title");
        }
      }
      const result = await client.query(`UPDATE games SET shared_free=COALESCE($3,shared_free),gameplay_mode=$4,
        library_hidden=$5,community_published=$6
        WHERE id=$1 AND created_by=$2 AND personal_only AND is_demo_free
        RETURNING id,title,image_url,0 AS from_price_coin_units,0 AS base_rate_coin_units_per_hour,
          0 AS available_hosts,0 AS active_players,0 AS surge_coin_units,
          10000 AS game_value_multiplier_bps,10000 AS demand_multiplier_bps,0 AS demand_reservations_15m,
          is_demo_free,personal_only,shared_free,gameplay_mode,library_hidden,community_published,rights_status`,
        [gameId, user.id, body.sharedFree ?? null, gameplayMode, libraryHidden, communityPublished]);
      if (!result.rowCount) throw new AppError(404, "Game not found");
      return result.rows[0];
    });
    return { game: gamePublic({ ...updated, session_price_coin_units: 0 }, config.freePlayEnabled) };
  });
  app.get<{ Params: { gameId: string } }>("/games/:gameId/hosts", async (request) => {
    const gameId = uuid(request.params.gameId, "game ID");
    const game = await pool.query(`SELECT id,title,image_url,is_demo_free,personal_only,shared_free,created_by,rights_status,
      gameplay_mode,library_hidden,community_published,
      reference_price_coin_units,reference_price_status FROM games
      WHERE id=$1 AND id<>$2`,
      [gameId, "00000000-0000-4000-8000-000000000001"]);
    if (!game.rowCount) throw new AppError(404, "Game not found");
    if (!isOfflineGame(game.rows[0].gameplay_mode) || game.rows[0].library_hidden) throw new AppError(404, "Game not found");
    const personal = game.rows[0].personal_only;
    const shared = Boolean(game.rows[0].shared_free);
    const communityAllowed = personal && Boolean(game.rows[0].community_published) &&
      !["revoked", "blocked"].includes(game.rows[0].rights_status);
    const sharedAllowed = shared && game.rows[0].rights_status === "cleared";
    const ownerOnly = personal && !(communityAllowed || sharedAllowed);
    if (!personal && game.rows[0].rights_status !== "cleared") throw new AppError(404, "Game not found");
    const user = await currentUser(request);
    if (ownerOnly && user?.id !== game.rows[0].created_by) throw new AppError(404, "Game not found");
    const demand = await pool.query(`SELECT count(*)::integer AS n FROM sessions s
      JOIN payment_orders o ON o.session_id=s.id WHERE s.game_id=$1
      AND s.created_at>now()-interval '15 minutes' AND o.provider='coins' AND ${PAID_COIN_DEMAND_PREDICATE}`, [gameId]);
    const found = await pool.query(`SELECT m.*,i.id AS installation_id FROM installations i
      JOIN machines m ON m.id=i.machine_id WHERE i.game_id=$1 AND i.enabled AND m.hosting_enabled
      AND (($3::uuid IS NULL AND NOT m.personal_only) OR
        m.owner_id=$3)
      AND ($4::uuid IS NULL OR m.owner_id<>$4 OR ($3::uuid IS NOT NULL AND $3=$4))
      AND m.last_seen>now()-interval '30 seconds'
      AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.machine_id=m.id AND s.status=ANY($2::text[]))`,
      [gameId, LIVE_STATUSES, personal ? game.rows[0].created_by : null, user?.id ?? null]);
    const hosts = found.rows.map((row) => {
      const latencyMs = row.latency_ms === null ? null : Number(row.latency_ms);
      const loss = row.packet_loss_pct === null ? null : Number(row.packet_loss_pct);
      const quality = latencyMs === null ? "Unknown" : latencyMs < 35 && (loss ?? 0) < 1 ? "Excellent" :
        latencyMs < 80 && (loss ?? 0) < 3 ? "Good" : "Fair";
      const base = Number(row.base_rate_coin_units_per_hour);
      const ownComputerFree = Boolean(user?.id && user.id === row.owner_id);
      const personalFree = ownComputerFree;
      const reference = game.rows[0].reference_price_coin_units === null ? null : Number(game.rows[0].reference_price_coin_units);
      const launchFree = ownComputerFree;
      const price = launchFree ? 0 : config.coinSessionPriceUnits;
      const hostEarnings = price;
      return { machineId: row.id, installationId: row.installation_id, personalFree, ownComputerFree, launchFree,
        name: publicHostLabel(row.name),
        hostDisplayName: publicHostLabel(row.public_host_name), gpu: row.gpu,
        ramGb: row.ram_gb, bandwidthMbps: row.bandwidth_mbps,
        currency: "COIN", coinScale: COIN_DISPLAY_SCALE, coinPricingMode: config.coinPricingMode,
        sessionPriceCoinUnits: price, pricePerSessionCoinUnits: price,
        pricePerHourCoinUnits: 0, rateCoinUnitsPerHour: 0,
        baseRateCoinUnitsPerHour: 0, hardwareBaseCoinUnitsPerHour: 0,
        gameReferencePriceCoinUnits: launchFree ? 0 : reference,
        gameValueMultiplierBps: 10000,
        demandMultiplierBps: 10000,
        demandReservations15m: Number(demand.rows[0].n),
        hostShareBasisPoints: HOST_SHARE_BASIS_POINTS, platformFeeBasisPoints: PLATFORM_FEE_BASIS_POINTS,
        surgeCoinUnits: 0,
        hostEarningsCoinUnitsPerSession: hostEarnings,
        potentialHostEarningsCoinUnitsPerSession: hostEarnings, activePlayers: 0,
        reliability: Number(row.reliability), latencyMs, connectionQuality: quality };
    });
    hosts.sort((a, b) => {
      const aScore = (a.latencyMs ?? 70) * 2 + (100 - a.reliability) * 2 + a.sessionPriceCoinUnits / COIN_DISPLAY_SCALE;
      const bScore = (b.latencyMs ?? 70) * 2 + (100 - b.reliability) * 2 + b.sessionPriceCoinUnits / COIN_DISPLAY_SCALE;
      return aScore - bScore;
    });
    const active = await pool.query("SELECT count(*)::integer AS n FROM sessions WHERE game_id=$1 AND status='active'", [gameId]);
    for (const host of hosts) host.activePlayers = active.rows[0].n;
    const lowestHost = hosts.length ? hosts.reduce((best, item) => item.sessionPriceCoinUnits < best.sessionPriceCoinUnits ? item : best) : null;
    return { game: gamePublic({ ...game.rows[0], is_demo_free: false,
      shared_free: shared && game.rows[0].rights_status === "cleared",
      available_hosts: hosts.length, from_price_coin_units: lowestHost?.sessionPriceCoinUnits ?? null,
      session_price_coin_units: lowestHost?.sessionPriceCoinUnits ?? null,
      base_rate_coin_units_per_hour: lowestHost?.baseRateCoinUnitsPerHour ?? null,
      active_players: active.rows[0].n, surge_coin_units: lowestHost?.surgeCoinUnits ?? 0,
      game_value_multiplier_bps: lowestHost?.gameValueMultiplierBps ?? 10000,
      demand_multiplier_bps: lowestHost?.demandMultiplierBps ?? 10000,
      demand_reservations_15m: lowestHost?.demandReservations15m ?? 0 }, config.freePlayEnabled), hosts };
  });

  app.get("/rtc/config", async (request) => {
    const user = await requireUser(request);
    let servers;
    try { servers = await iceServers(config, user.id); }
    catch (error) { app.log.error(safeErrorMetadata(error), "WebRTC relay preflight failed"); throw new AppError(503, "Game connection service is unavailable"); }
    return { iceServers: servers,
      iceTransportPolicy: process.env.NODE_ENV !== "production" && process.env.FORCE_RELAY_ICE === "true" ? "relay" : "all" };
  });

  app.get("/host/machines", async (request) => {
    const user = await requireUser(request);
    const rows = await pool.query(`SELECT m.*,
      cs.id AS current_session_id,cs.status AS current_session_status,cs.active_at AS current_session_started_at,
      cg.title AS current_game_title,coalesce(e.total,0) AS earnings_paise
      FROM machines m
      LEFT JOIN LATERAL (SELECT * FROM sessions s WHERE s.machine_id=m.id AND s.status=ANY($2::text[])
        ORDER BY s.created_at DESC LIMIT 1) cs ON true
      LEFT JOIN games cg ON cg.id=cs.game_id
      LEFT JOIN LATERAL (SELECT sum(amount_paise)::integer AS total FROM earnings WHERE machine_id=m.id) e ON true
      WHERE m.owner_id=$1 ORDER BY m.created_at DESC`, [user.id, LIVE_STATUSES]);
    const ids = rows.rows.map((row) => row.id);
    if (ids.length) {
      const market = await pool.query(`SELECT i.machine_id,g.id AS game_id,g.is_demo_free,
        g.reference_price_coin_units,
        (SELECT count(DISTINCT ready_machine.id)::integer FROM installations ready_installation
          JOIN machines ready_machine ON ready_machine.id=ready_installation.machine_id
          WHERE ready_installation.game_id=g.id AND ready_installation.enabled AND ready_machine.hosting_enabled
            AND ready_machine.last_seen>now()-interval '30 seconds'
            AND NOT EXISTS(SELECT 1 FROM sessions busy WHERE busy.machine_id=ready_machine.id AND busy.status=ANY($3::text[]))
            AND ((NOT g.personal_only AND NOT ready_machine.personal_only AND g.rights_status='cleared')
              OR (g.personal_only AND g.shared_free AND ready_machine.owner_id=g.created_by AND g.rights_status='cleared')
              OR (g.personal_only AND g.community_published
                AND ready_machine.owner_id=g.created_by AND g.rights_status NOT IN ('revoked','blocked')))
        ) AS available_suppliers,
        (SELECT count(*)::integer FROM sessions sx WHERE sx.game_id=g.id AND sx.status='active') AS active_players,
        (SELECT count(*)::integer FROM sessions s JOIN payment_orders o ON o.session_id=s.id
          WHERE s.game_id=g.id AND s.created_at>now()-interval '15 minutes'
          AND o.provider='coins' AND ${PAID_COIN_DEMAND_PREDICATE}) AS recent_demand
        FROM installations i JOIN games g ON g.id=i.game_id JOIN machines m ON m.id=i.machine_id
        WHERE i.machine_id=ANY($1::uuid[]) AND i.enabled AND g.gameplay_mode='offline'
          AND NOT g.library_hidden AND ((g.rights_status='cleared' AND NOT g.personal_only)
            OR (g.personal_only AND g.community_published AND g.created_by=$2
              AND g.rights_status NOT IN ('revoked','blocked')))
        `, [ids, user.id, LIVE_STATUSES]);
      const byId = new Map<string, Record<string, any>>(rows.rows.map((row) => [row.id, row]));
      for (const row of market.rows) {
        const machine = byId.get(row.machine_id)!;
        machine.market_active_players = Number(machine.market_active_players ?? 0) + row.active_players;
        machine.potential_host_earnings_coin_units_per_session = Math.max(
          Number(machine.potential_host_earnings_coin_units_per_session ?? 0), config.coinSessionPriceUnits);
      }
    }
    return { machines: rows.rows.map((row) => machinePublic(row, config.freePlayEnabled)) };
  });
  app.post("/host/machines", async (request, reply) => {
    const user = await requireUser(request);
    const body = bodyObject(request);
    const name = nonempty(body.name, "name", 100);
    const gpu = body.gpu === undefined ? "Host agent will detect GPU after pairing" : nonempty(body.gpu, "gpu", 100);
    if (body.gpu !== undefined && !/nvidia|geforce|rtx|gtx/i.test(gpu)) throw new AppError(400, "NVIDIA GPU with NVENC is required for this MVP");
    const cpu = body.cpu === undefined ? null : nonempty(body.cpu, "cpu", 100);
    const ramGb = int(body.ramGb ?? 0, "ramGb", 0, 1024);
    const bandwidthMbps = int(body.bandwidthMbps ?? 0, "bandwidthMbps", 0, 100000);
    const baseRate = hostRateFromBody(body);
    const agentToken = token();
    const id = randomUUID();
    const publicHostName = body.publicHostName === undefined ? `Host #${id.slice(0, 6).toUpperCase()}` :
      nonempty(body.publicHostName, "publicHostName", 60);
    if (publicHostName.includes("@")) throw new AppError(400, "Public host name cannot be an email address");
    const found = await pool.query(`INSERT INTO machines(id,owner_id,name,public_host_name,gpu,cpu,ram_gb,bandwidth_mbps,
      base_price_per_hour_paise,base_rate_coin_units_per_hour,agent_token_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [id, user.id, name, publicHostName, gpu, cpu, ramGb, bandwidthMbps, baseRate, baseRate, tokenHash(agentToken)]);
    reply.code(201);
    return { machine: machinePublic(found.rows[0], config.freePlayEnabled), agentToken };
  });
  app.patch<{ Params: { id: string } }>("/host/machines/:id", async (request) => {
    const id = uuid(request.params.id, "machine ID");
    await requireMachineAccess(request, id);
    const body = bodyObject(request);
    const hostProtocolMajor = body.protocolMajor === undefined ? null : int(body.protocolMajor, "protocolMajor", 1, 65535);
    // A missing version identifies an existing legacy host; keep it online until it is upgraded.
    if (hostProtocolMajor !== null && !isCompatibleProtocolMajor(hostProtocolMajor) && body.hostingEnabled !== false) {
      throw new AppError(409, protocolMismatchMessage(hostProtocolMajor));
    }
    const patch: Record<string, unknown> = {};
    if (body.name !== undefined) patch.name = nonempty(body.name, "name", 100);
    if (body.publicHostName !== undefined) {
      patch.public_host_name = nonempty(body.publicHostName, "publicHostName", 60);
      if (String(patch.public_host_name).includes("@")) throw new AppError(400, "Public host name cannot be an email address");
    }
    if (body.baseRateCoinUnitsPerHour !== undefined || body.basePricePerHourPaise !== undefined) {
      const rate = hostRateFromBody(body);
      patch.base_rate_coin_units_per_hour = rate;
      // Keep the old column as a compatibility mirror; no cash checkout reads it.
      patch.base_price_per_hour_paise = rate;
    }
    if (body.gpu !== undefined) {
      patch.gpu = nonempty(body.gpu, "gpu", 100);
      if (!/nvidia|geforce|rtx|gtx/i.test(String(patch.gpu))) throw new AppError(400, "NVIDIA GPU with NVENC is required");
    }
    if (body.cpu !== undefined) patch.cpu = nonempty(body.cpu, "cpu", 100);
    if (body.ramGb !== undefined) patch.ram_gb = int(body.ramGb, "ramGb", 0, 1024);
    if (body.bandwidthMbps !== undefined) patch.bandwidth_mbps = int(body.bandwidthMbps, "bandwidthMbps", 0, 100000);
    if (body.hostingEnabled !== undefined) {
      if (typeof body.hostingEnabled !== "boolean") throw new AppError(400, "hostingEnabled must be boolean");
      patch.hosting_enabled = body.hostingEnabled;
    }
    if (body.personalOnly !== undefined) {
      if (typeof body.personalOnly !== "boolean") throw new AppError(400, "personalOnly must be boolean");
      patch.personal_only = body.personalOnly;
    }
    if (!Object.keys(patch).length) throw new AppError(400, "No machine fields provided");
    const fields = Object.keys(patch);
    const result = await pool.query(`UPDATE machines SET ${fields.map((key, i) => `${key}=$${i + 2}`).join(",")}
      WHERE id=$1 RETURNING *`, [id, ...Object.values(patch)]);
    if (hostProtocolMajor !== null) hostBuilds.set(id, {
      protocolMajor: hostProtocolMajor,
      version: typeof body.hostBuildVersion === "string" ? body.hostBuildVersion.slice(0, 40) : "unknown",
      buildId: typeof body.hostBuildId === "string" ? body.hostBuildId.slice(0, 80) : "unknown",
      seenAt: Date.now(),
    });
    if (body.hostingEnabled === false) {
      send(hostSockets.get(id), { type: "stop_hosting", payload: { reason: "host_stop" } });
      const active = await pool.query("SELECT id FROM sessions WHERE machine_id=$1 AND status=ANY($2::text[])", [id, LIVE_STATUSES]);
      for (const row of active.rows) await sessions.end(row.id, "host_stop");
    }
    return { machine: machinePublic(result.rows[0], config.freePlayEnabled) };
  });
  app.post<{ Params: { id: string } }>("/host/machines/:id/agent-token/rotate", async (request) => {
    const id = uuid(request.params.id, "machine ID");
    const user = await requireUser(request);
    const found = await pool.query("SELECT id FROM machines WHERE id=$1 AND owner_id=$2", [id, user.id]);
    if (!found.rowCount) throw new AppError(403, "Machine does not belong to this account");
    const agentToken = token();
    await pool.query("UPDATE machines SET agent_token_hash=$2 WHERE id=$1", [id, tokenHash(agentToken)]);
    hostSockets.get(id)?.close(1008, "Agent token rotated");
    return { agentToken };
  });
  app.post<{ Params: { id: string } }>("/host/machines/:id/pairing-code", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const id = uuid(request.params.id, "machine ID");
    const user = await requireUser(request);
    if (request.body !== undefined && request.body !== null &&
        (typeof request.body !== "object" || Array.isArray(request.body) || Object.keys(request.body as object).length !== 0)) {
      throw new AppError(400, "Pairing code request does not accept a body");
    }
    const rawCode = token();
    const codeHash = tokenHash(rawCode);
    const codeId = randomUUID();
    const result = await transaction(async (client) => {
      const machine = await client.query("SELECT id FROM machines WHERE id=$1 AND owner_id=$2 FOR UPDATE", [id, user.id]);
      if (!machine.rowCount) throw new AppError(404, "Machine not found");
      await client.query(`UPDATE host_pairing_codes SET revoked_at=now()
        WHERE machine_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL`, [id]);
      return client.query(`INSERT INTO host_pairing_codes(id,machine_id,owner_id,code_hash,expires_at)
        VALUES($1,$2,$3,$4,now()+interval '5 minutes') RETURNING expires_at`, [codeId, id, user.id, codeHash]);
    });
    const expiresAt = (result.rows[0].expires_at as Date).toISOString();
    reply.header("Cache-Control", "no-store");
    return { pairingUrl: `p2playr://pair?code=${encodeURIComponent(rawCode)}`, expiresAt };
  });
  app.post("/host/pairing-codes/exchange", {
    config: { rateLimit: { max: 8, timeWindow: "5 minutes" } }
  }, async (request, reply) => {
    const body = bodyObject(request);
    if (Object.keys(body).some((key) => key !== "code")) {
      throw new AppError(400, "Only the one-time pairing code is accepted");
    }
    const code = nonempty(body.code, "code", 64);
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new AppError(400, "Invalid pairing code");
    let origin: URL;
    try { origin = new URL("https://p2playr.com"); }
    catch { throw new AppError(503, "Host pairing service origin is not configured safely"); }
    if (origin.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && origin.protocol === "http:" && origin.hostname === "localhost")) {
      throw new AppError(503, "Host pairing service origin is not configured safely");
    }
    if (origin.username || origin.password || origin.search || origin.hash || !["", "/"].includes(origin.pathname)) {
      throw new AppError(503, "Host pairing service origin is not configured safely");
    }
    const codeHash = tokenHash(code);
    const pointer = await pool.query("SELECT machine_id FROM host_pairing_codes WHERE code_hash=$1", [codeHash]);
    if (!pointer.rowCount) throw new AppError(404, "Pairing code not found or already used");
    const agentToken = token();
    const machineId = pointer.rows[0].machine_id as string;
    await transaction(async (client) => {
      // Lock in machine→code order, matching issuance and serializing against reservations.
      const machine = await client.query("SELECT id,owner_id FROM machines WHERE id=$1 FOR UPDATE", [machineId]);
      const pairing = await client.query(`SELECT id,owner_id,expires_at,consumed_at,revoked_at
        FROM host_pairing_codes WHERE code_hash=$1 AND machine_id=$2 FOR UPDATE`, [codeHash, machineId]);
      const row = pairing.rows[0];
      if (!machine.rowCount || !row || row.owner_id !== machine.rows[0].owner_id) {
        throw new AppError(409, "Pairing code is no longer valid");
      }
      if (row.consumed_at || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) {
        throw new AppError(409, "Pairing code expired or already used");
      }
      const active = await client.query("SELECT 1 FROM sessions WHERE machine_id=$1 AND status=ANY($2::text[]) LIMIT 1",
        [machineId, LIVE_STATUSES]);
      if (active.rowCount) throw new AppError(409, "End the active game session before pairing this PC again");
      await client.query("UPDATE host_pairing_codes SET consumed_at=now() WHERE id=$1", [row.id]);
      await client.query("UPDATE machines SET agent_token_hash=$2 WHERE id=$1", [machineId, tokenHash(agentToken)]);
    });
    reply.header("Cache-Control", "no-store");
    hostSockets.get(machineId)?.close(1008, "Host pairing token rotated");
    return { machineId, apiUrl: origin.origin, agentToken };
  });
  app.post<{ Params: { id: string } }>("/host/machines/:id/heartbeat", async (request) => {
    const id = uuid(request.params.id, "machine ID");
    if (!await agentMachine(request, id)) throw new AppError(401, "Agent token required");
    const body = bodyObject(request);
    const hostProtocolMajor = body.protocolMajor === undefined ? null : int(body.protocolMajor, "protocolMajor", 1, 65535);
    if (hostProtocolMajor !== null && !isCompatibleProtocolMajor(hostProtocolMajor)) {
      throw new AppError(409, protocolMismatchMessage(hostProtocolMajor));
    }
    const latency = optionalInt(body.latencyMs, "latencyMs", 0, 5000);
    const jitter = optionalInt(body.jitterMs, "jitterMs", 0, 5000);
    const loss = body.packetLossPct === undefined ? null : Number(body.packetLossPct);
    if (loss !== null && (!Number.isFinite(loss) || loss < 0 || loss > 100)) throw new AppError(400, "Invalid packetLossPct");
    const bandwidth = optionalInt(body.bandwidthMbps, "bandwidthMbps", 0, 100000);
    const sessionId = body.sessionId == null ? null : uuid(body.sessionId, "session ID");
    if (hostProtocolMajor !== null) hostBuilds.set(id, {
      protocolMajor: hostProtocolMajor,
      version: typeof body.hostBuildVersion === "string" ? body.hostBuildVersion.slice(0, 40) : "unknown",
      buildId: typeof body.hostBuildId === "string" ? body.hostBuildId.slice(0, 80) : "unknown",
      seenAt: Date.now(),
    });
    await pool.query(`UPDATE machines SET last_seen=now(),latency_ms=coalesce($2,latency_ms),
      jitter_ms=coalesce($3,jitter_ms),packet_loss_pct=coalesce($4,packet_loss_pct),
      bandwidth_mbps=coalesce($5,bandwidth_mbps) WHERE id=$1`, [id, latency, jitter, loss, bandwidth]);
    const sessionActive = sessionId ? Boolean((await pool.query(
      "SELECT 1 FROM sessions WHERE id=$1 AND machine_id=$2 AND status=ANY($3::text[])",
      [sessionId, id, LIVE_STATUSES])).rowCount) : null;
    return { ok: true, signalingConnected: hostSockets.get(id)?.readyState === 1, sessionActive,
      ...runtimeVersion(id) };
  });
  app.get<{ Params: { id: string } }>("/host/machines/:id/agent-status", async (request) => {
    const id = uuid(request.params.id, "machine ID");
    if (!await agentMachine(request, id)) throw new AppError(401, "Agent token required");
    const found = await pool.query("SELECT hosting_enabled FROM machines WHERE id=$1", [id]);
    return { hostingEnabled: Boolean(found.rows[0]?.hosting_enabled) };
  });
  app.post("/host/games", async (request, reply) => {
    const user = await requireUser(request);
    const body = bodyObject(request);
    const title = nonempty(body.title, "title", 160);
    if (body.offlinePlayable !== undefined && typeof body.offlinePlayable !== "boolean") {
      throw new AppError(400, "offlinePlayable must be boolean");
    }
    const gameplayMode = classifyGameplayMode(title, body.offlinePlayable === true);
    if (body.offlinePlayable === true && gameplayMode === "online") throw new AppError(409, onlineOnlyError());
    const imageUrl = body.imageUrl === undefined ? null : nonempty(body.imageUrl, "imageUrl", 1000);
    const submittedReferencePrice = body.gameReferencePriceCoinUnits === undefined ? null :
      int(body.gameReferencePriceCoinUnits, "gameReferencePriceCoinUnits", 0, 1_000_000_000);
    try {
      const result = await pool.query(`INSERT INTO games(id,title,image_url,created_by,submitted_reference_price_coin_units,
        reference_price_status,reference_price_submitted_by,gameplay_mode) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
        RETURNING id,title,image_url,rights_status,reference_price_status,gameplay_mode`,
        [randomUUID(), title, imageUrl, user.id, submittedReferencePrice, submittedReferencePrice === null ? "none" : "pending",
          submittedReferencePrice === null ? null : user.id, gameplayMode]);
      reply.code(201);
      return { game: { id: result.rows[0].id, title, imageUrl, rightsStatus: "pending",
        gameplayMode: result.rows[0].gameplay_mode,
        gameReferencePriceCoinUnits: null, submittedGameReferencePriceCoinUnits: submittedReferencePrice,
        gameReferencePriceStatus: result.rows[0].reference_price_status } };
    } catch (error: any) {
      if (error.code === "23505") throw new AppError(409, "Game title already exists");
      throw error;
    }
  });
  app.post<{ Params: { id: string } }>("/host/machines/:id/personal-games", async (request, reply) => {
    const machineId = uuid(request.params.id, "machine ID");
    if (!await agentMachine(request, machineId)) throw new AppError(401, "Paired host agent token required");
    const body = bodyObject(request);
    if (Object.keys(body).some((key) => !["title", "type", "offlinePlayable"].includes(key))) {
      throw new AppError(400, "Only title, type, and offlinePlayable metadata are accepted");
    }
    const title = nonempty(body.title, "title", 160);
    if (body.offlinePlayable !== undefined && typeof body.offlinePlayable !== "boolean") {
      throw new AppError(400, "offlinePlayable must be boolean");
    }
    const requestedMode = classifyGameplayMode(title, body.offlinePlayable === true);
    if (requestedMode === "online") throw new AppError(409, onlineOnlyError());
    if (!isOfflineGame(requestedMode)) throw new AppError(400, offlinePlayableError());
    if (body.type !== "executable" && body.type !== "steam") throw new AppError(400, "Invalid installation type");
    const result = await transaction(async (client) => {
      const machine = await client.query("SELECT owner_id FROM machines WHERE id=$1 FOR UPDATE", [machineId]);
      if (!machine.rowCount) throw new AppError(404, "Machine not found");
      const ownerId = machine.rows[0].owner_id as string;
      await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [ownerId]);
      let game = await client.query(`SELECT id,title,gameplay_mode FROM games WHERE created_by=$1 AND personal_only
        AND lower(title)=lower($2) FOR UPDATE`, [ownerId, title]);
      let created = false;
      if (!game.rowCount) {
        game = await client.query(`INSERT INTO games(id,title,created_by,personal_only,is_demo_free,shared_free,gameplay_mode)
          VALUES($1,$2,$3,true,true,false,$4) RETURNING id,title,gameplay_mode`, [randomUUID(), title, ownerId, requestedMode]);
        created = true;
      } else {
        if (game.rows[0].gameplay_mode === "online") throw new AppError(409, onlineOnlyError());
        game = await client.query(`UPDATE games SET gameplay_mode=$2
          WHERE id=$1 RETURNING id,title,gameplay_mode`, [game.rows[0].id, requestedMode]);
      }
      const installation = await client.query(`INSERT INTO installations(id,machine_id,game_id,type,controller_supported,
        keyboard_supported,mouse_supported,enabled) VALUES($1,$2,$3,$4,false,false,false,false)
        ON CONFLICT (machine_id,game_id,type) DO UPDATE SET enabled=installations.enabled RETURNING id,enabled,
          controller_supported,keyboard_supported,mouse_supported`,
        [randomUUID(), machineId, game.rows[0].id, body.type]);
      return { gameId: game.rows[0].id as string, title: game.rows[0].title as string,
        gameplayMode: game.rows[0].gameplay_mode as string,
        installationId: installation.rows[0].id as string, created,
        enabled: Boolean(installation.rows[0].enabled), controllerSupported: Boolean(installation.rows[0].controller_supported),
        keyboardSupported: Boolean(installation.rows[0].keyboard_supported), mouseSupported: Boolean(installation.rows[0].mouse_supported) };
    });
    reply.code(result.created ? 201 : 200);
    return { gameId: result.gameId, title: result.title, gameplayMode: result.gameplayMode, installation: {
      id: result.installationId, machineId, gameId: result.gameId,
      type: body.type, enabled: result.enabled,
      controllerSupported: result.controllerSupported, keyboardSupported: result.keyboardSupported, mouseSupported: result.mouseSupported
    } };
  });
  app.post<{ Params: { id: string } }>("/host/machines/:id/installations", async (request, reply) => {
    const machineId = uuid(request.params.id, "machine ID");
    await requireMachineAccess(request, machineId);
    const body = bodyObject(request);
    const gameId = uuid(body.gameId, "game ID");
    const type = body.type;
    if (type !== "executable" && type !== "steam") throw new AppError(400, "Invalid installation type");
    const game = await pool.query("SELECT id,personal_only,created_by,gameplay_mode,library_hidden FROM games WHERE id=$1", [gameId]);
    if (!game.rowCount) throw new AppError(404, "Game not found");
    if (game.rows[0].personal_only) {
      const machine = await pool.query("SELECT owner_id FROM machines WHERE id=$1", [machineId]);
      if (machine.rows[0]?.owner_id !== game.rows[0].created_by) throw new AppError(403, "Personal games belong on your own PC");
    }
    for (const key of ["controllerSupported", "keyboardSupported", "mouseSupported", "enabled"]) {
      if (body[key] !== undefined && typeof body[key] !== "boolean") throw new AppError(400, `${key} must be boolean`);
    }
    if (body.enabled === true && (!isOfflineGame(game.rows[0].gameplay_mode) || game.rows[0].library_hidden)) {
      throw new AppError(409, "Confirm offline play and restore the title before enabling this installation");
    }
    const result = await pool.query(`INSERT INTO installations(id,machine_id,game_id,type,controller_supported,
      keyboard_supported,mouse_supported,enabled) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (machine_id,game_id,type) DO UPDATE SET controller_supported=excluded.controller_supported,
      keyboard_supported=excluded.keyboard_supported,mouse_supported=excluded.mouse_supported,
      enabled=excluded.enabled RETURNING *`,
      [randomUUID(), machineId, gameId, type, body.controllerSupported ?? true,
        body.keyboardSupported ?? true, body.mouseSupported ?? true, body.enabled ?? false]);
    const row = result.rows[0];
    reply.code(201);
    return { installation: { id: row.id, machineId, gameId, type, enabled: row.enabled,
      gameplayMode: game.rows[0].gameplay_mode,
      controllerSupported: row.controller_supported, keyboardSupported: row.keyboard_supported,
      mouseSupported: row.mouse_supported } };
  });
  app.patch<{ Params: { id: string } }>("/host/installations/:id", async (request) => {
    const id = uuid(request.params.id, "installation ID");
    const found = await pool.query(`SELECT i.machine_id,g.gameplay_mode,g.library_hidden FROM installations i
      JOIN games g ON g.id=i.game_id WHERE i.id=$1`, [id]);
    if (!found.rowCount) throw new AppError(404, "Installation not found");
      await requireMachineAccess(request, found.rows[0].machine_id);
      const body = bodyObject(request);
      if (typeof body.enabled !== "boolean") throw new AppError(400, "enabled must be boolean");
      if (body.enabled && (!isOfflineGame(found.rows[0].gameplay_mode) || found.rows[0].library_hidden)) {
        throw new AppError(409, "Confirm offline play and restore the title before enabling this installation");
      }
      for (const key of ["controllerSupported", "keyboardSupported", "mouseSupported"] as const) {
        if (body[key] !== undefined && typeof body[key] !== "boolean") {
          throw new AppError(400, `${key} must be boolean when provided`);
        }
      }
      const result = await pool.query(
        `UPDATE installations SET enabled=$2,
          controller_supported=COALESCE($3, controller_supported),
          keyboard_supported=COALESCE($4, keyboard_supported),
          mouse_supported=COALESCE($5, mouse_supported)
         WHERE id=$1 RETURNING *`,
        [id, body.enabled, body.controllerSupported ?? null, body.keyboardSupported ?? null, body.mouseSupported ?? null]);
      const row = result.rows[0];
      return { installation: { id: row.id, machineId: row.machine_id, gameId: row.game_id, type: row.type,
        gameplayMode: found.rows[0].gameplay_mode,
        enabled: row.enabled, controllerSupported: row.controller_supported,
        keyboardSupported: row.keyboard_supported, mouseSupported: row.mouse_supported } };
  });
  app.post<{ Params: { id: string } }>("/host/installations/:id/publish", async (request) => {
    const id = uuid(request.params.id, "installation ID");
    const installation = await pool.query("SELECT machine_id FROM installations WHERE id=$1", [id]);
    if (!installation.rowCount) throw new AppError(404, "Installation not found");
    await requireMachineAccess(request, installation.rows[0].machine_id);
    const published = await transaction(async (client) => {
      const found = await client.query(`SELECT i.id,i.machine_id,i.game_id,i.enabled,
          i.keyboard_supported,i.mouse_supported,m.owner_id AS machine_owner_id,
          g.created_by AS game_owner_id,g.title,g.personal_only,g.rights_status,
          g.gameplay_mode,g.library_hidden,g.community_published
        FROM installations i JOIN machines m ON m.id=i.machine_id
        JOIN games g ON g.id=i.game_id WHERE i.id=$1 FOR UPDATE OF i,m,g`, [id]);
      if (!found.rowCount) throw new AppError(404, "Installation not found");
      const row = found.rows[0];
      if (row.machine_owner_id !== row.game_owner_id) {
        throw new AppError(403, "Community publishing is limited to a game's creator on their own PC");
      }
      if (!row.personal_only) throw new AppError(409, "Only a personal game can be published from this installation");
      if (!isOfflineGame(row.gameplay_mode)) throw new AppError(409, "Confirm offline play before publishing this title");
      if (row.library_hidden) throw new AppError(409, "Restore this title to the owner's library before publishing it");
      if (["revoked", "blocked"].includes(row.rights_status)) {
        throw new AppError(409, "This title is blocked from community play");
      }
      if (!row.enabled) throw new AppError(409, "Enable this installation after a successful capture test before publishing it");
      if (!row.keyboard_supported || !row.mouse_supported) {
        throw new AppError(409, "Verify keyboard and mouse input before publishing this title");
      }
      const updated = await client.query(`UPDATE games SET community_published=true
        WHERE id=$1 AND created_by=$2 AND personal_only
        RETURNING title,personal_only,rights_status,gameplay_mode,library_hidden,community_published`,
        [row.game_id, row.game_owner_id]);
      if (!updated.rowCount) throw new AppError(409, "This title is no longer available for community publishing");
      return { ...row, ...updated.rows[0], community_published: true };
    });
    return { installation: { id: published.id, machineId: published.machine_id, gameId: published.game_id,
      enabled: published.enabled, keyboardSupported: published.keyboard_supported,
      mouseSupported: published.mouse_supported,
      game: { title: published.title, personalOnly: Boolean(published.personal_only),
        communityPublished: true, rightsStatus: published.rights_status,
        gameplayMode: published.gameplay_mode, libraryHidden: Boolean(published.library_hidden) } } };
  });
  app.get<{ Params: { id: string } }>("/host/installations/:id", async (request) => {
    const id = uuid(request.params.id, "installation ID");
    const found = await pool.query(`SELECT i.id,i.machine_id,i.game_id,i.type,i.enabled,
      i.controller_supported,i.keyboard_supported,i.mouse_supported,
      g.title,g.personal_only,g.shared_free,g.is_demo_free,g.rights_status,g.gameplay_mode,g.library_hidden,g.community_published
      FROM installations i JOIN games g ON g.id=i.game_id WHERE i.id=$1`, [id]);
    if (!found.rowCount) throw new AppError(404, "Installation not found");
    const row = found.rows[0];
    await requireMachineAccess(request, row.machine_id);
    return { installation: { id: row.id, machineId: row.machine_id, gameId: row.game_id, type: row.type,
      enabled: row.enabled, controllerSupported: row.controller_supported,
      keyboardSupported: row.keyboard_supported, mouseSupported: row.mouse_supported,
      game: { title: row.title, personalOnly: row.personal_only, sharedFree: row.shared_free,
        isDemoFree: row.is_demo_free, rightsStatus: row.rights_status,
        communityPublished: row.community_published,
        gameplayMode: row.gameplay_mode, libraryHidden: row.library_hidden } } };
  });
  app.get("/host/earnings", async (request) => {
    const user = await requireUser(request);
    const [coinRows, cashRows] = await Promise.all([
      pool.query(`SELECT l.session_id,s.machine_id,l.delta,l.created_at FROM coin_ledger l
        JOIN sessions s ON s.id=l.session_id WHERE l.user_id=$1 AND l.kind='session_earn'
        ORDER BY l.created_at DESC,l.id DESC LIMIT 100`, [user.id]),
      pool.query("SELECT * FROM earnings WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 100", [user.id])
    ]);
    const totalCoinUnits = coinRows.rows.reduce((sum, row) => sum + Number(row.delta), 0);
    const legacyCashTotalPaise = cashRows.rows.reduce((sum, row) => sum + Number(row.amount_paise), 0);
    return { currency: "COIN", coinScale: COIN_DISPLAY_SCALE, totalCoinUnits,
      coinEarnings: coinRows.rows.map((row) => ({ sessionId: row.session_id, machineId: row.machine_id,
        amountCoinUnits: Number(row.delta), currency: "COIN", coinScale: COIN_DISPLAY_SCALE,
        status: "settled", createdAt: row.created_at.toISOString() })),
      legacyCashTotalPaise, legacyCashEarnings: cashRows.rows.map((row) => ({ sessionId: row.session_id,
        machineId: row.machine_id, amountPaise: Number(row.amount_paise), currency: "INR",
        status: row.status, createdAt: row.created_at.toISOString() })) };
  });

  app.get("/me/sessions", async (request) => {
    const user = await requireUser(request);
    const rows = await pool.query(`${SESSION_SELECT} WHERE s.player_id=$1 ORDER BY s.created_at DESC LIMIT 20`, [user.id]);
    return { sessions: rows.rows.map(publicSession) };
  });

  app.post("/sessions/reserve", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
    const user = await requireUser(request);
    const body = bodyObject(request);
    const result = await sessions.reserve(user.id, uuid(body.installationId, "installation ID"), body.minutes === undefined ? 60 : int(body.minutes, "minutes", 15, 60));
    reply.code(201);
    return result;
  });
  app.get<{ Params: { id: string } }>("/sessions/:id", async (request) => ({ session: (await requireSessionAccess(request, uuid(request.params.id, "session ID"))).session }));
  app.post<{ Params: { id: string } }>("/sessions/:id/payment/order", async (request) => {
    const user = await requireUser(request);
    return sessions.paymentOrder(uuid(request.params.id, "session ID"), user.id);
  });
  app.post<{ Params: { id: string } }>("/sessions/:id/payment/coins", async (request) => {
    const user = await requireUser(request);
    return { session: await sessions.payWithCoins(uuid(request.params.id, "session ID"), user.id) };
  });
  app.post<{ Params: { id: string } }>("/sessions/:id/payment/mock", async () => {
    throw new AppError(409, "Cash and mock checkout are disabled; pay with coins or use free personal play");
  });
  app.post<{ Params: { id: string } }>("/sessions/:id/payment/free", async (request) => {
    const user = await requireUser(request);
    const id = uuid(request.params.id, "session ID");
    const existing = await pool.query(`SELECT o.provider_order_id,o.provider FROM sessions s
      LEFT JOIN payment_orders o ON o.session_id=s.id WHERE s.id=$1 AND s.player_id=$2`, [id, user.id]);
    if (existing.rowCount && existing.rows[0].provider && existing.rows[0].provider !== "free") {
      throw new AppError(409, "Cash checkout is disabled; use coin checkout for this reservation");
    }
    // The current web checkout verifies a zero-cost owner-personal session directly.
    // Ensure its idempotent free order here; the explicit /payment/order call remains supported.
    const freeOrder = existing.rowCount && existing.rows[0].provider === "free"
      ? { orderId: existing.rows[0].provider_order_id as string }
      : await sessions.paymentOrder(id, user.id);
    return { session: await sessions.confirmPayment(id, freeOrder.orderId, `free_pay_${id}`) };
  });
  app.post<{ Params: { id: string } }>("/sessions/:id/payment/verify", async () => {
    throw new AppError(409, "Cash checkout is disabled; pay with coins or use free personal play");
  });
  app.post("/payments/webhook", async (request) => {
    const raw = (request as FastifyRequest & { rawBody?: Buffer }).rawBody;
    const signature = request.headers["x-razorpay-signature"];
    if (!raw || !sessions.razorpay.validWebhook(raw, typeof signature === "string" ? signature : undefined)) throw new AppError(401, "Invalid webhook signature");
    const eventId = request.headers["x-razorpay-event-id"];
    if (typeof eventId !== "string" || !eventId) throw new AppError(400, "Missing webhook event ID");
    const body = bodyObject(request);
    const eventType = typeof body.event === "string" ? body.event : "unknown";
    await pool.query(`INSERT INTO payment_events(provider_event_id,event_type) VALUES($1,$2)
      ON CONFLICT DO NOTHING`, [eventId, eventType]);
    const previous = await pool.query("SELECT processed_at FROM payment_events WHERE provider_event_id=$1", [eventId]);
    if (previous.rows[0]?.processed_at) return { ok: true, duplicate: true };
    if (eventType === "payment.captured") {
      const entity = (body.payload as any)?.payment?.entity;
      if (entity?.id && entity?.order_id) {
        const order = await pool.query("SELECT session_id,amount_paise FROM payment_orders WHERE provider_order_id=$1 AND provider='razorpay'", [entity.order_id]);
        if (order.rowCount) {
          const payment = await sessions.razorpay.fetchPayment(entity.id);
          if (isCapturedPayment(payment, entity.order_id, order.rows[0].amount_paise)) {
            await sessions.confirmPayment(order.rows[0].session_id, entity.order_id, entity.id);
          }
        }
      }
    } else if (eventType === "transfer.processed" || eventType === "transfer.failed") {
      const entity = (body.payload as any)?.transfer?.entity;
      if (entity?.id) await pool.query("UPDATE earnings SET status=$2,updated_at=now() WHERE provider_transfer_id=$1", [entity.id, eventType === "transfer.processed" ? "transferred" : "failed"]);
    }
    await pool.query("UPDATE payment_events SET processed_at=now() WHERE provider_event_id=$1", [eventId]);
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/sessions/:id/end", async (request) => {
    const id = uuid(request.params.id, "session ID");
    const access = await requireSessionAccess(request, id);
    const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
    const reason = access.role === "player" ? "player_end" :
      (["host_fault", "host_stop", "completed", "connection_failed"].includes(String(body.reason)) ? String(body.reason) : "host_stop");
    return { session: await sessions.end(id, reason) };
  });

  function requireAdmin(request: FastifyRequest) {
    const supplied = request.headers["x-admin-token"];
    if (!config.adminToken || typeof supplied !== "string") throw new AppError(403, "Admin access denied");
    const left = Buffer.from(tokenHash(supplied), "hex");
    const right = Buffer.from(tokenHash(config.adminToken), "hex");
    if (!timingSafeEqual(left, right)) throw new AppError(403, "Admin access denied");
  }
  app.post("/admin/coins/grant", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => {
    requireAdmin(request);
    const body = bodyObject(request);
    const userId = uuid(body.userId, "user ID");
    const amountUnits = body.amountCoinUnits ?? body.amountUnits;
    if (body.amountCoinUnits !== undefined && body.amountUnits !== undefined) throw new AppError(400, "Send only amountCoinUnits");
    if (!validCoinUnits(amountUnits) || amountUnits > 300_000) throw new AppError(400, "Invalid amountCoinUnits; operator grants are capped at 3,000 coins");
    const reason = nonempty(body.reason, "reason", 240);
    if (reason.length < 8) throw new AppError(400, "Grant reason must be at least 8 characters");
    const idempotencyKey = uuid(body.idempotencyKey, "idempotency key");
    const actorTokenHash = tokenHash(request.headers["x-admin-token"] as string);
    const grantId = randomUUID();
    const result = await transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`coin-grant:${idempotencyKey}`]);
      await client.query("SELECT id FROM coin_treasury_accounts WHERE id=1 FOR UPDATE");
      const userRow = await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [userId]);
      if (!userRow.rowCount) throw new AppError(404, "User not found");
      const existing = await client.query("SELECT id,recipient_id,amount,reason,actor_token_hash FROM coin_grants WHERE idempotency_key=$1", [idempotencyKey]);
      if (existing.rowCount) {
        const row = existing.rows[0];
        if (row.recipient_id !== userId || Number(row.amount) !== amountUnits || row.reason !== reason || row.actor_token_hash !== actorTokenHash) {
          throw new AppError(409, "Idempotency key was already used for a different grant");
        }
        const balance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [userId]);
        return { grantId: row.id as string, balanceUnits: Number(balance.rows[0].balance), treasuryBalanceCoinUnits: null as number | null };
      }
      const treasury = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_treasury_ledger");
      const treasuryBalance = Number(treasury.rows[0].balance);
      if (!Number.isSafeInteger(treasuryBalance) || treasuryBalance < amountUnits) {
        throw new AppError(409, "The coin treasury is depleted; no coins were issued");
      }
      const inserted = await client.query(`INSERT INTO coin_grants(id,recipient_id,amount,reason,idempotency_key,actor_token_hash)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [grantId, userId, amountUnits, reason, idempotencyKey, actorTokenHash]);
      const currentBalance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [userId]);
      const currentUnits = Number(currentBalance.rows[0].balance);
      if (!Number.isSafeInteger(currentUnits) || currentUnits > Number.MAX_SAFE_INTEGER - amountUnits) {
        throw new AppError(409, "User balance cannot accept this grant");
      }
      await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,grant_id)
        VALUES($1,$2,$3,'promotional_grant',$4)`, [randomUUID(), userId, amountUnits, grantId]);
      await client.query(`INSERT INTO coin_treasury_ledger(id,delta,kind,grant_id,idempotency_key,actor_token_hash)
        VALUES($1,$2,'grant',$3,$4,$5)`, [randomUUID(), -amountUnits, grantId, `grant:${grantId}`, actorTokenHash]);
      const balance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [userId]);
      return { grantId: inserted.rows[0].id as string, balanceUnits: Number(balance.rows[0].balance), treasuryBalanceCoinUnits: treasuryBalance - amountUnits };
    });
    return { ...result, balanceCoinUnits: result.balanceUnits, amountCoinUnits: amountUnits,
      currency: "COIN", coinScale: COIN_DISPLAY_SCALE, scale: COIN_DISPLAY_SCALE };
  });
  app.post("/admin/coin-invites", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    requireAdmin(request);
    const body = bodyObject(request);
    if (Object.keys(body).some((key) => !["email", "reason", "idempotencyKey", "expiresInHours"].includes(key))) {
      throw new AppError(400, "Unexpected invitation field");
    }
    const email = nonempty(body.email, "email", 254).toLowerCase();
    if (!EMAIL.test(email)) throw new AppError(400, "Use a valid invitee email");
    const reason = nonempty(body.reason, "reason", 240);
    if (reason.length < 8) throw new AppError(400, "Invitation reason must be at least 8 characters");
    const idempotencyKey = uuid(body.idempotencyKey, "idempotency key");
    const expiresInHours = body.expiresInHours === undefined ? 168 : int(body.expiresInHours, "expiresInHours", 1, 720);
    const actorTokenHash = tokenHash(request.headers["x-admin-token"] as string);
    const rawCode = token();
    const codeHash = tokenHash(rawCode);
    const inviteId = randomUUID();
    const result = await transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`coin-invite:${idempotencyKey}`]);
      const existing = await client.query("SELECT id,invitee_email,reason,expires_at FROM coin_invites WHERE idempotency_key=$1", [idempotencyKey]);
      if (existing.rowCount) {
        const row = existing.rows[0];
        if (row.invitee_email !== email || row.reason !== reason) throw new AppError(409, "Idempotency key was already used for another invitation");
        return { id: row.id as string, expiresAt: (row.expires_at as Date).toISOString(), issued: false };
      }
      await client.query(`UPDATE coin_invites SET revoked_at=now() WHERE invitee_email=$1 AND claimed_by IS NULL
        AND revoked_at IS NULL AND expires_at<=now()`, [email]);
      const open = await client.query(`SELECT id FROM coin_invites WHERE invitee_email=$1 AND claimed_by IS NULL
        AND revoked_at IS NULL AND expires_at>now() FOR UPDATE`, [email]);
      if (open.rowCount) throw new AppError(409, "This participant already has an active starter invitation");
      const inserted = await client.query(`INSERT INTO coin_invites(id,invite_code_hash,invitee_email,amount_coin_units,
        reason,idempotency_key,actor_token_hash,expires_at)
        VALUES($1,$2,$3,3000,$4,$5,$6,now()+($7::integer*interval '1 hour')) RETURNING expires_at`,
        [inviteId, codeHash, email, reason, idempotencyKey, actorTokenHash, expiresInHours]);
      return { id: inviteId, expiresAt: (inserted.rows[0].expires_at as Date).toISOString(), issued: true };
    });
    reply.header("Cache-Control", "no-store");
    return { inviteId: result.id, inviteCode: result.issued ? rawCode : null,
      inviteUrl: result.issued ? `https://p2playr.com/#invite=${encodeURIComponent(rawCode)}` : null,
      amountCoinUnits: 3_000, currency: "COIN", coinScale: COIN_DISPLAY_SCALE,
      expiresAt: result.expiresAt, issued: result.issued,
      replayNote: result.issued ? null : "The previously issued code is not shown again; revoke it and issue a replacement if it was lost" };
  });
  app.get("/admin/coin-invites", async (request) => {
    requireAdmin(request);
    const rows = await pool.query(`SELECT id,invitee_email,amount_coin_units,reason,expires_at,revoked_at,claimed_by,claimed_at,created_at
      FROM coin_invites ORDER BY created_at DESC LIMIT 200`);
    return { invitations: rows.rows.map((row) => ({ inviteId: row.id, email: row.invitee_email,
      amountCoinUnits: Number(row.amount_coin_units), currency: "COIN", coinScale: COIN_DISPLAY_SCALE,
      reason: row.reason, expiresAt: row.expires_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null,
      claimedBy: row.claimed_by, claimedAt: row.claimed_at?.toISOString() ?? null, createdAt: row.created_at.toISOString() })) };
  });
  app.post<{ Params: { id: string } }>("/admin/coin-invites/:id/revoke", async (request) => {
    requireAdmin(request);
    const id = uuid(request.params.id, "invitation ID");
    const result = await pool.query(`UPDATE coin_invites SET revoked_at=now()
      WHERE id=$1 AND claimed_by IS NULL AND revoked_at IS NULL RETURNING id`, [id]);
    if (!result.rowCount) throw new AppError(409, "Invitation is missing, already claimed, or already revoked");
    return { inviteId: id, revoked: true };
  });
  app.post("/coins/invites/redeem", { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } }, async (request) => {
    const user = await requireUser(request);
    const body = bodyObject(request);
    if (Object.keys(body).some((key) => key !== "code")) throw new AppError(400, "Only an invitation code is accepted");
    const code = nonempty(body.code, "code", 64);
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new AppError(400, "Invalid invitation code");
    const codeHash = tokenHash(code);
    const idempotencyKey = randomUUID();
    const result = await transaction(async (client) => {
      await client.query("SELECT id FROM coin_treasury_accounts WHERE id=1 FOR UPDATE");
      const recipient = await client.query("SELECT id,email FROM users WHERE id=$1 FOR UPDATE", [user.id]);
      if (!recipient.rowCount) throw new AppError(401, "Sign in again to claim starter coins");
      const inviteRows = await client.query(`SELECT * FROM coin_invites WHERE invite_code_hash=$1 FOR UPDATE`, [codeHash]);
      const invite = inviteRows.rows[0];
      if (!invite) throw new AppError(404, "Invitation code not found");
      if (invite.claimed_by) {
        if (invite.claimed_by !== user.id) throw new AppError(409, "Invitation was already claimed");
        const prior = await client.query("SELECT id,amount FROM coin_grants WHERE invite_id=$1", [invite.id]);
        const balance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [user.id]);
        return { grantId: prior.rows[0].id as string, amountCoinUnits: Number(prior.rows[0].amount),
          balanceCoinUnits: Number(balance.rows[0].balance), replayed: true };
      }
      if (invite.revoked_at) throw new AppError(409, "Invitation was revoked");
      if (new Date(invite.expires_at).getTime() <= Date.now()) throw new AppError(410, "Invitation has expired");
      if (String(recipient.rows[0].email).toLowerCase() !== invite.invitee_email) {
        throw new AppError(403, "Invitation was issued to a different email address");
      }
      const priorClaim = await client.query("SELECT id FROM coin_invites WHERE claimed_by=$1", [user.id]);
      if (priorClaim.rowCount) throw new AppError(409, "Starter coins were already claimed for this account");
      const amountCoinUnits = Number(invite.amount_coin_units);
      const treasury = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_treasury_ledger");
      const treasuryBalance = Number(treasury.rows[0].balance);
      if (!Number.isSafeInteger(treasuryBalance) || treasuryBalance < amountCoinUnits) {
        throw new AppError(409, "The starter coin pool is depleted; no coins were issued");
      }
      const grantId = randomUUID();
      await client.query(`INSERT INTO coin_grants(id,recipient_id,amount,reason,idempotency_key,actor_token_hash,source,invite_id)
        VALUES($1,$2,$3,$4,$5,$6,'invite',$7)`, [grantId, user.id, amountCoinUnits, invite.reason, invite.id, invite.actor_token_hash, invite.id]);
      await client.query(`INSERT INTO coin_ledger(id,user_id,delta,kind,grant_id)
        VALUES($1,$2,$3,'promotional_grant',$4)`, [randomUUID(), user.id, amountCoinUnits, grantId]);
      await client.query(`INSERT INTO coin_treasury_ledger(id,delta,kind,grant_id,idempotency_key,actor_token_hash)
        VALUES($1,$2,'grant',$3,$4,$5)`, [randomUUID(), -amountCoinUnits, grantId, `grant:${grantId}`, invite.actor_token_hash]);
      await client.query("UPDATE coin_invites SET claimed_by=$2,claimed_at=now() WHERE id=$1", [invite.id, user.id]);
      const balance = await client.query("SELECT coalesce(sum(delta),0)::bigint AS balance FROM coin_ledger WHERE user_id=$1", [user.id]);
      return { grantId, amountCoinUnits, balanceCoinUnits: Number(balance.rows[0].balance), replayed: false };
    });
    return { claimed: true, ...result, currency: "COIN", coinScale: COIN_DISPLAY_SCALE };
  });
  app.get("/admin/coins/reconciliation", async (request) => {
    requireAdmin(request);
    const snapshot = await pool.query(`WITH
      user_totals AS (SELECT coalesce(sum(delta),0)::numeric AS units FROM coin_ledger),
      treasury_totals AS (SELECT coalesce(sum(delta),0)::numeric AS units FROM coin_treasury_ledger),
      seed_totals AS (
        SELECT coalesce(sum(delta),0)::numeric AS units,
          coalesce(sum(delta) FILTER (WHERE issuance_id IS NULL),0)::numeric AS pilot_units,
          coalesce(sum(delta) FILTER (WHERE issuance_id IS NOT NULL),0)::numeric AS issued_units
        FROM coin_treasury_ledger WHERE kind='seed'
      ),
      session_totals AS (
        SELECT s.id,
          coalesce(sum(-l.delta) FILTER (WHERE l.kind='session_spend'),0) AS held,
          coalesce(sum(l.delta) FILTER (WHERE l.kind IN ('session_refund','session_earn')),0) +
            coalesce((SELECT sum(t.delta) FROM coin_treasury_ledger t WHERE t.session_id=s.id AND t.kind='session_fee'),0) AS credited
        FROM sessions s LEFT JOIN coin_ledger l ON l.session_id=s.id
        WHERE s.currency_code='COIN' GROUP BY s.id
      ),
      outstanding_totals AS (
        SELECT coalesce(sum(greatest(held-credited,0)),0)::numeric AS units,
          count(*) FILTER (WHERE held>credited)::integer AS sessions FROM session_totals
      )
      SELECT user_totals.units AS users, treasury_totals.units AS treasury,
        seed_totals.units AS seed, seed_totals.pilot_units AS pilot_seed,
        seed_totals.issued_units AS issued, outstanding_totals.units AS outstanding,
        outstanding_totals.sessions AS outstanding_sessions
      FROM user_totals CROSS JOIN treasury_totals CROSS JOIN seed_totals CROSS JOIN outstanding_totals`);
    const userBalanceCoinUnits = Number(snapshot.rows[0].users);
    const treasuryBalanceCoinUnits = Number(snapshot.rows[0].treasury);
    const outstandingReservationCoinUnits = Number(snapshot.rows[0].outstanding);
    const seedCoinUnits = Number(snapshot.rows[0].seed);
    const pilotSeedCoinUnits = Number(snapshot.rows[0].pilot_seed);
    const issuedCoinUnits = Number(snapshot.rows[0].issued);
    const totalSupplyCoinUnits = userBalanceCoinUnits + treasuryBalanceCoinUnits + outstandingReservationCoinUnits;
    if (![userBalanceCoinUnits, treasuryBalanceCoinUnits, outstandingReservationCoinUnits, seedCoinUnits,
      pilotSeedCoinUnits, issuedCoinUnits, totalSupplyCoinUnits].every(Number.isSafeInteger)) {
      throw new Error("Coin supply reconciliation exceeds the supported integer range");
    }
    return { currency: "COIN", coinScale: COIN_DISPLAY_SCALE, seedCoinUnits, pilotSeedCoinUnits, issuedCoinUnits,
      userBalanceCoinUnits, treasuryBalanceCoinUnits, outstandingReservationCoinUnits,
      totalSupplyCoinUnits, discrepancyCoinUnits: totalSupplyCoinUnits - seedCoinUnits,
      unreconciledSessionCount: Number(snapshot.rows[0].outstanding_sessions), reconciles: totalSupplyCoinUnits === seedCoinUnits };
  });
  app.post<{ Params: { id: string } }>("/admin/games/:id/clear", async (request) => {
    requireAdmin(request);
    const id = uuid(request.params.id, "game ID");
    const body = bodyObject(request);
    const evidence = nonempty(body.rightsEvidenceUrl, "rightsEvidenceUrl", 1000);
    const found = await pool.query(`UPDATE games SET rights_status='cleared',rights_evidence_url=$2,cleared_at=now()
      WHERE id=$1 RETURNING id,title,rights_status`, [id, evidence]);
    if (!found.rowCount) throw new AppError(404, "Game not found");
    return { game: found.rows[0] };
  });
  app.post<{ Params: { id: string } }>("/admin/games/:id/reference-price", async (request) => {
    requireAdmin(request);
    const id = uuid(request.params.id, "game ID");
    const body = bodyObject(request);
    if (Object.keys(body).some((key) => !["gameReferencePriceCoinUnits", "reason"].includes(key)) ||
        !Object.prototype.hasOwnProperty.call(body, "gameReferencePriceCoinUnits")) {
      throw new AppError(400, "Provide gameReferencePriceCoinUnits and reason");
    }
    const amount = body.gameReferencePriceCoinUnits === null ? null :
      int(body.gameReferencePriceCoinUnits, "gameReferencePriceCoinUnits", 0, 1_000_000_000);
    const reason = nonempty(body.reason, "reason", 240);
    if (reason.length < 8) throw new AppError(400, "Review reason must be at least 8 characters");
    const actorTokenHash = tokenHash(request.headers["x-admin-token"] as string);
    const updated = await transaction(async (client) => {
      const game = await client.query(`UPDATE games SET reference_price_coin_units=$2,reference_price_status='reviewed',
        reference_price_reviewed_by=NULL,reference_price_reviewed_by_token_hash=$3,reference_price_reviewed_at=now()
        WHERE id=$1 RETURNING id,title,reference_price_coin_units,reference_price_status,reference_price_reviewed_at`,
        [id, amount, actorTokenHash]);
      if (!game.rowCount) throw new AppError(404, "Game not found");
      await client.query(`INSERT INTO game_reference_price_events(id,game_id,reference_price_coin_units,reason,actor_token_hash)
        VALUES($1,$2,$3,$4,$5)`, [randomUUID(), id, amount, reason, actorTokenHash]);
      return game.rows[0];
    });
    return { game: { id: updated.id, title: updated.title,
      gameReferencePriceCoinUnits: updated.reference_price_coin_units === null ? null : Number(updated.reference_price_coin_units),
      gameReferencePriceStatus: updated.reference_price_status,
      reviewedAt: updated.reference_price_reviewed_at.toISOString(), currency: "COIN", coinScale: COIN_DISPLAY_SCALE } };
  });
  app.post<{ Params: { userId: string } }>("/admin/hosts/:userId/payout-account", async (request) => {
    requireAdmin(request);
    const userId = uuid(request.params.userId, "user ID");
    const body = bodyObject(request);
    const accountId = nonempty(body.linkedAccountId, "linkedAccountId", 100);
    if (!/^acc_[A-Za-z0-9]+$/.test(accountId)) throw new AppError(400, "Invalid Razorpay Route account ID");
    await pool.query(`INSERT INTO host_payout_accounts(user_id,linked_account_id) VALUES($1,$2)
      ON CONFLICT (user_id) DO UPDATE SET linked_account_id=excluded.linked_account_id,approved_at=now()`, [userId, accountId]);
    return { ok: true };
  });

  app.get<{ Querystring: { machineId?: string } }>("/ws/host", { websocket: true,
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (socket, request) => {
    const buffered: any[] = [];
    let handleSignal: ((data: any) => Promise<void>) | null = null;
    let queue = Promise.resolve();
    let pendingSignals = 0, socketClosed = false;
    const enqueue = (data: any, alreadyCounted = false) => {
      if (socketClosed) return;
      if (!alreadyCounted) {
        if (pendingSignals >= 32) { socket.close(1008, "Signal queue full"); return; }
        pendingSignals++;
      }
      queue = queue.then(async () => { if (!socketClosed && handleSignal) await handleSignal(data); })
        .catch((error) => app.log.warn(safeErrorMetadata(error), "Host signal processing failed"))
        .finally(() => { pendingSignals--; });
    };
    const dispatch = (data: any) => {
      if (socketClosed) return;
      if (!handleSignal) {
        if (pendingSignals >= 8) { socket.close(1008, "Pre-auth signal queue full"); return; }
        pendingSignals++;
        buffered.push(data);
        return;
      }
      enqueue(data);
    };
    socket.on("message", dispatch);
    socket.on("close", () => { socketClosed = true; });
    if (request.headers.origin && request.headers.origin !== config.webOrigin) { socket.close(1008, "Origin denied"); return; }
    const machineId = request.query.machineId;
    if (!machineId || !UUID.test(machineId) || !await agentMachine(request, machineId)) { socket.close(1008, "Unauthorized host"); return; }
    const machine = await pool.query("SELECT hosting_enabled FROM machines WHERE id=$1", [machineId]);
    if (!machine.rows[0]?.hosting_enabled) { socket.close(1008, "Hosting disabled"); return; }
    const prior = hostSockets.get(machineId);
    if (prior && prior !== socket) prior.close(1000, "Replaced by new host connection");
    hostSockets.set(machineId, socket);
    await pool.query("UPDATE machines SET last_seen=now() WHERE id=$1", [machineId]);
    const active = await pool.query(`SELECT id FROM sessions WHERE machine_id=$1 AND status IN
      ('payment_confirmed','host_connected','game_launched','player_connected','active')`, [machineId]);
    for (const row of active.rows) {
      const session = await sessions.get(row.id);
      if (session) sessions.onStart(session);
    }
    let messageWindow = Date.now(), messageCount = 0;
    handleSignal = async (data) => {
      try {
        if (Date.now() - messageWindow > 60_000) { messageWindow = Date.now(); messageCount = 0; }
        if (++messageCount > 240) { socket.close(1008, "Signal rate exceeded"); return; }
        const msg = JSON.parse(data.toString()) as Record<string, any>;
        if (msg.type === "heartbeat") {
          await pool.query("UPDATE machines SET last_seen=now() WHERE id=$1", [machineId]);
          return;
        }
        if (!msg.sessionId || !UUID.test(msg.sessionId)) return;
        const session = await sessions.get(msg.sessionId);
        if (!session || session.machineId !== machineId) return;
        if (msg.type === "status") {
          if (["host_connected", "game_launched", "player_connected", "active"].includes(msg.payload?.status)) {
            await sessions.advance(session.id, machineId, msg.payload.status);
          }
        } else if (msg.type === "stop") {
          await sessions.end(session.id, ["host_fault", "host_stop", "completed", "connection_failed"].includes(msg.payload?.reason) ? msg.payload.reason : "host_fault");
        } else if (msg.type === "input_warning" && LIVE_STATUSES.includes(session.status) && session.status !== "reserved") {
          const warning = { type: "input_warning", sessionId: session.id, payload: { reason: "host_input_queue_full" } };
          send(playerSockets.get(session.id), warning);
          send(relayPlayerSockets.get(session.id), warning);
        } else if (msg.type === "transport_failed" && LIVE_STATUSES.includes(session.status) && session.status !== "reserved") {
          send(playerSockets.get(session.id), { type: "transport_failed", sessionId: session.id, payload: msg.payload });
        } else if (["answer", "ice"].includes(msg.type) && LIVE_STATUSES.includes(session.status) && session.status !== "reserved") {
          if (validSignalPayload(msg.type, msg.payload)) send(playerSockets.get(session.id), { type: msg.type, sessionId: session.id, payload: msg.payload });
        }
      } catch (error) { app.log.warn(safeErrorMetadata(error), "Host signal rejected"); }
    };
    for (const data of buffered.splice(0)) enqueue(data, true);
    socket.on("close", () => { if (hostSockets.get(machineId) === socket) hostSockets.delete(machineId); });
  });
  app.get<{ Querystring: { sessionId?: string } }>("/ws/player", { websocket: true,
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (socket, request) => {
    const buffered: any[] = [];
    let handleSignal: ((data: any) => Promise<void>) | null = null;
    let queue = Promise.resolve();
    let pendingSignals = 0, socketClosed = false;
    const enqueue = (data: any, alreadyCounted = false) => {
      if (socketClosed) return;
      if (!alreadyCounted) {
        if (pendingSignals >= 32) { socket.close(1008, "Signal queue full"); return; }
        pendingSignals++;
      }
      queue = queue.then(async () => { if (!socketClosed && handleSignal) await handleSignal(data); })
        .catch((error) => app.log.warn(safeErrorMetadata(error), "Player signal processing failed"))
        .finally(() => { pendingSignals--; });
    };
    const dispatch = (data: any) => {
      if (socketClosed) return;
      if (!handleSignal) {
        if (pendingSignals >= 8) { socket.close(1008, "Pre-auth signal queue full"); return; }
        pendingSignals++;
        buffered.push(data);
        return;
      }
      enqueue(data);
    };
    socket.on("message", dispatch);
    socket.on("close", () => { socketClosed = true; });
    if (request.headers.origin !== config.webOrigin) { socket.close(1008, "Origin denied"); return; }
    const sessionId = request.query.sessionId;
    const user = await currentUser(request);
    if (!sessionId || !UUID.test(sessionId) || !user) { socket.close(1008, "Unauthorized player"); return; }
    const session = await sessions.get(sessionId);
    if (!session || session.playerId !== user.id || session.status === "reserved") { socket.close(1008, "Session unavailable"); return; }
    const prior = playerSockets.get(sessionId);
    if (prior && prior !== socket) prior.close(1000, "Replaced by new player connection");
    const pendingEnd = playerDisconnectTimers.get(sessionId);
    if (pendingEnd) { clearTimeout(pendingEnd); playerDisconnectTimers.delete(sessionId); }
    playerSockets.set(sessionId, socket);
    send(socket, { type: "session_status", sessionId, payload: { status: session.status,
      activeAt: session.activeAt, startedAt: session.startedAt, playbackReadyAt: session.playbackReadyAt,
      ...runtimeVersion(session.machineId) } });
    let messageWindow = Date.now(), messageCount = 0;
    handleSignal = async (data) => {
      try {
        if (Date.now() - messageWindow > 60_000) { messageWindow = Date.now(); messageCount = 0; }
        if (++messageCount > 240) { socket.close(1008, "Signal rate exceeded"); return; }
        const msg = JSON.parse(data.toString()) as Record<string, any>;
        if (msg.sessionId !== sessionId) return;
        const current = await sessions.get(sessionId);
        if (!current || !LIVE_STATUSES.includes(current.status) || current.status === "reserved") return;
        if (msg.type === "stop") await sessions.end(sessionId, "player_end");
        else if (msg.type === "playback_ready") await sessions.markPlaybackReady(sessionId, user.id);
        else if (["offer", "ice"].includes(msg.type) && validSignalPayload(msg.type, msg.payload)) {
          send(hostSockets.get(current.machineId), { type: msg.type, sessionId, payload: msg.payload });
        }
      } catch (error) { app.log.warn(safeErrorMetadata(error), "Player signal rejected"); }
    };
    for (const data of buffered.splice(0)) enqueue(data, true);
    socket.on("close", () => {
      if (playerSockets.get(sessionId) !== socket) return;
      playerSockets.delete(sessionId);
      const pending = setTimeout(async () => {
        playerDisconnectTimers.delete(sessionId);
        if (playerSockets.has(sessionId)) return;
        try {
          const current = await sessions.get(sessionId);
          if (current && LIVE_STATUSES.includes(current.status) && current.status !== "reserved") {
            await sessions.end(sessionId, "player_end");
          }
        } catch (error) { app.log.error({ ...safeErrorMetadata(error), sessionId }, "Player disconnect cleanup failed"); }
      }, config.playerReconnectGraceMs);
      pending.unref();
      playerDisconnectTimers.set(sessionId, pending);
    });
  });

  // HTTPS WebSocket media path for networks where WebRTC ICE cannot reach the PC.
  // Only the authenticated host for this session can publish video, and only
  // the reserved player can receive it or send scoped game input.
  app.get<{ Querystring: { sessionId?: string } }>("/ws/relay/host", { websocket: true }, async (socket, request) => {
    const sessionId = request.query.sessionId;
    if (!sessionId || !UUID.test(sessionId)) { socket.close(1008, "Invalid session"); return; }
    const session = await sessions.get(sessionId);
    if (!session || !await agentMachine(request, session.machineId) || !LIVE_STATUSES.includes(session.status) || session.status === "reserved") {
      socket.close(1008, "Unauthorized host"); return;
    }
    relayHostSockets.get(sessionId)?.close(1000, "Replaced");
    relayHostSockets.set(sessionId, socket);
    send(relayPlayerSockets.get(sessionId), { type: "relay_ready", sessionId });
    socket.on("message", (data, isBinary) => {
      if (!isBinary) return;
      const frame = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (frame.byteLength > 256 * 1024) return;
      const packetized = frame.byteLength >= 6 && frame[0] === 0x50 && frame[1] === 0x32 && frame[2] === 0x52 && frame[3] === 0x4d && frame[4] === 1;
      const unitKind = packetized ? frame[5] : -1;
      const bytes = packetized ? frame.subarray(6) : frame;
      if (unitKind === 0) relayInitSegments.set(sessionId, Buffer.from(bytes));
      const initSegment = unitKind === 0 || (!packetized && isInitMediaSegment(bytes));
      const keyframeSegment = unitKind === 1 && isKeyframeMediaSegment(bytes);
      if (!packetized && initSegment) relayInitSegments.set(sessionId, Buffer.from(bytes));
      const player = relayPlayerSockets.get(sessionId);
      if (player?.readyState === 1) {
        if (player.bufferedAmount > 4 * 1024 * 1024) {
          player.close(1013, "Video receiver too slow");
          return;
        }
        if (!initSegment && packetized) {
          if (player.bufferedAmount > 512 * 1024) relayBackpressured.add(sessionId);
          if (relayBackpressured.has(sessionId)) {
            if (!keyframeSegment || player.bufferedAmount > 128 * 1024) {
              relayDroppedSegments.set(sessionId, (relayDroppedSegments.get(sessionId) ?? 0) + 1);
              return;
            }
            const dropped = relayDroppedSegments.get(sessionId) ?? 0;
            player.send(JSON.stringify({ type: "relay_gap", sessionId, payload: { dropped } }));
            relayDroppedSegments.delete(sessionId);
            relayBackpressured.delete(sessionId);
          }
        } else if (!initSegment && player.bufferedAmount > 4 * 1024 * 1024) {
          player.close(1013, "Video receiver too slow");
          return;
        }
        player.send(bytes, { binary: true });
      }
    });
    socket.on("close", () => {
      if (relayHostSockets.get(sessionId) === socket) {
        relayHostSockets.delete(sessionId);
        relayInitSegments.delete(sessionId);
        relayBackpressured.delete(sessionId);
        relayDroppedSegments.delete(sessionId);
      }
    });
  });

  app.get<{ Querystring: { sessionId?: string; profile?: string } }>("/ws/relay/player", { websocket: true }, async (socket, request) => {
    if (request.headers.origin !== config.webOrigin) { socket.close(1008, "Origin denied"); return; }
    const sessionId = request.query.sessionId;
    const user = await currentUser(request);
    if (!sessionId || !UUID.test(sessionId) || !user) { socket.close(1008, "Unauthorized player"); return; }
    const session = await sessions.get(sessionId);
    if (!session || session.playerId !== user.id || !LIVE_STATUSES.includes(session.status) || session.status === "reserved") {
      socket.close(1008, "Session unavailable"); return;
    }
    relayPlayerSockets.get(sessionId)?.close(1000, "Replaced");
    relayPlayerSockets.set(sessionId, socket);
    relayBackpressured.delete(sessionId);
    relayDroppedSegments.delete(sessionId);
    const cachedInit = relayInitSegments.get(sessionId);
    if (cachedInit && socket.readyState === 1) socket.send(cachedInit, { binary: true });
    const streamProfile = request.query.profile === "phone" ? "phone" : "pc";
    relayPlayerProfiles.set(sessionId, streamProfile);
    const pendingEnd = playerDisconnectTimers.get(sessionId);
    if (pendingEnd) { clearTimeout(pendingEnd); playerDisconnectTimers.delete(sessionId); }
    send(socket, { type: "session_status", sessionId, payload: { status: session.status,
      activeAt: session.activeAt, startedAt: session.startedAt, playbackReadyAt: session.playbackReadyAt,
      ...runtimeVersion(session.machineId) } });
    if (["game_launched", "player_connected", "active"].includes(session.status)) {
      send(hostSockets.get(session.machineId), { type: "relay_start", sessionId,
        payload: { streamProfile } });
    }
    const inputBudget = new RelayInputBudget();
    let windowStart = Date.now(), controlCount = 0;
    socket.on("message", (data, isBinary) => {
      if (isBinary || (Array.isArray(data) ? data.reduce((sum, part) => sum + part.byteLength, 0) : data.byteLength) > 2048) return;
      if (Date.now() - windowStart > 1000) { windowStart = Date.now(); controlCount = 0; }
      try {
        const message = JSON.parse(data.toString()) as Record<string, unknown>;
        if (message.type === "playback_ready" && message.sessionId === sessionId) {
          if (++controlCount > 30) { socket.close(1008, "Control signal rate exceeded"); return; }
          void sessions.markPlaybackReady(sessionId, user.id).catch((error) => app.log.warn({ ...safeErrorMetadata(error), sessionId }, "Relay playback readiness rejected"));
          return;
        }
        if (message.type === "probe" && Number.isSafeInteger(message.id)) {
          if (++controlCount > 30) { socket.close(1008, "Control signal rate exceeded"); return; }
          socket.send(JSON.stringify({ type: "probe_ack", id: message.id }));
          return;
        }
        if (message.type !== "input" || message.sessionId !== sessionId || !message.payload || typeof message.payload !== "object") return;
        const payload = message.payload as Record<string, unknown>;
        const inputDecision = inputBudget.accept(payload, Date.now());
        if (inputDecision === "drop") return;
        if (inputDecision === "close") { socket.close(1008, "Input rate exceeded"); return; }
        const host = relayHostSockets.get(sessionId);
        if (!host || host.readyState !== 1 || host.bufferedAmount > 128 * 1024) {
          if (host?.readyState === 1) host.close(1013, "Input channel congested");
          socket.close(1013, "Host input channel unavailable");
          return;
        }
        host.send(JSON.stringify({ type: "input", payload: message.payload }), (error) => {
          if (error && socket.readyState === 1) socket.close(1011, "Input delivery failed");
        });
      } catch { /* Ignore malformed input. */ }
    });
    socket.on("close", () => {
      if (relayPlayerSockets.get(sessionId) !== socket) return;
      relayPlayerSockets.delete(sessionId);
      relayPlayerProfiles.delete(sessionId);
      const pending = setTimeout(async () => {
        playerDisconnectTimers.delete(sessionId);
        if (relayPlayerSockets.has(sessionId)) return;
        try {
          const current = await sessions.get(sessionId);
          if (current && LIVE_STATUSES.includes(current.status) && current.status !== "reserved") await sessions.end(sessionId, "player_end");
        } catch (error) { app.log.error({ ...safeErrorMetadata(error), sessionId }, "Relay player disconnect cleanup failed"); }
      }, config.playerReconnectGraceMs);
      pending.unref(); playerDisconnectTimers.set(sessionId, pending);
    });
  });

  if (process.env.P2PLAY_SERVE_SITE === "true") {
    await app.register(fastifyStatic, {
      root: fileURLToPath(new URL("../../web/out/", import.meta.url)),
      prefix: "/",
      extensions: ["html"],
      index: ["index.html"],
      redirect: false,
      cacheControl: true,
      setHeaders(response, path) {
        if (path.endsWith(".html") || path.endsWith(".txt") || path.endsWith("P2PlayrHost-release.json")) {
          response.header("Cache-Control", "no-store");
        }
      }
    });
    // A nested export (host/signin.html) creates a host directory next to
    // host.html. Serve page files explicitly so the directory cannot shadow
    // the dashboard, including URLs with query strings or a trailing slash.
    for (const [page, file] of [["/", "index.html"], ["/host", "host.html"],
      ["/host/signin", "host/signin.html"], ["/diagnostics/player", "diagnostics/player.html"]]) {
      for (const path of page === "/" ? [page] : [page, `${page}/`]) {
        app.get(path, async (_request, reply) => reply.header("Cache-Control", "no-store")
          .sendFile(file, { cacheControl: false }));
      }
    }
  }

  let watchdogRunning = false;
  const watchdog = setInterval(async () => {
    if (watchdogRunning) return;
    watchdogRunning = true;
    try {
      const stale = await pool.query(`SELECT s.id,
        CASE WHEN s.status='reserved' AND s.reservation_expires_at<now() THEN 'reservation_expired'
          WHEN s.status IN ('payment_confirmed','host_connected','game_launched','player_connected','active')
            AND (m.last_seen IS NULL OR m.last_seen<now()-interval '30 seconds') THEN 'host_disconnected'
          WHEN s.status='active' AND s.active_at + s.reserved_minutes * interval '1 minute'<now() THEN 'time_limit'
          WHEN s.status IN ('payment_confirmed','host_connected','game_launched','player_connected')
            AND s.currency_code='COIN' AND s.startup_expires_at IS NOT NULL
            AND s.startup_expires_at<now() THEN 'startup_timeout'
          WHEN s.status IN ('payment_confirmed','host_connected','game_launched','player_connected')
            AND coalesce(s.currency_code,'INR')<>'COIN'
            AND s.updated_at<now()-interval '2 minutes' THEN 'startup_timeout'
        END AS reason
        FROM sessions s JOIN machines m ON m.id=s.machine_id
        WHERE s.status=ANY($1::text[]) ORDER BY s.created_at LIMIT 100`, [LIVE_STATUSES]);
      for (const row of stale.rows) if (row.reason) await sessions.end(row.id, row.reason);
      const pending = await pool.query(`SELECT id FROM sessions WHERE status IN ('usage_finalized','failed')
        AND settlement_status IN ('pending_refund','pending_payout','failed_refund','failed_payout') LIMIT 20`);
      for (const row of pending.rows) {
        try { await sessions.settle(row.id); } catch (error) { app.log.warn({ ...safeErrorMetadata(error), sessionId: row.id }, "Settlement retry deferred"); }
      }
    } catch (error) { app.log.error(safeErrorMetadata(error), "Watchdog failed"); }
    finally { watchdogRunning = false; }
  }, 10_000);
  watchdog.unref();
  app.addHook("onClose", async () => {
    clearInterval(watchdog);
    while (watchdogRunning) await new Promise((resolve) => setTimeout(resolve, 25));
    for (const timer of playerDisconnectTimers.values()) clearTimeout(timer);
    playerDisconnectTimers.clear();
    if (pool.totalCount > 0) {
      try {
        const openSessions = await pool.query("SELECT id FROM sessions WHERE status=ANY($1::text[]) ORDER BY created_at", [LIVE_STATUSES]);
        for (const row of openSessions.rows) {
          try { await sessions.end(row.id, "host_disconnected"); }
          catch (error) { app.log.error({ ...safeErrorMetadata(error), sessionId: row.id }, "Could not reconcile session during API shutdown"); }
        }
      } catch (error) { app.log.error(safeErrorMetadata(error), "Could not load sessions during API shutdown"); }
    }
      await closePool();
  });
  return app;
}

export { issueCoinAllocation, STARTER_COIN_UNITS };

function validSignalPayload(type: string, payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const value = payload as Record<string, unknown>;
  if (type === "offer") return typeof value.sdp === "string" && value.sdp.length < 65536 &&
    (value.streamProfile === undefined || value.streamProfile === "phone" || value.streamProfile === "pc");
  if (type === "answer") return typeof value.sdp === "string" && value.sdp.length < 65536;
  if (type === "ice") return typeof value.candidate === "string" && value.candidate.length < 4096 &&
    (value.sdpMid === undefined || value.sdpMid === null || typeof value.sdpMid === "string") &&
    (value.sdpMLineIndex === undefined || value.sdpMLineIndex === null || Number.isInteger(value.sdpMLineIndex));
  return false;
}
