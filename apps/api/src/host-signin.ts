import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool, transaction } from "./db.js";
import { token, tokenHash } from "./security.js";
import { AppError } from "./sessions.js";
import { DEFAULT_HOST_RATE_COIN_UNITS_PER_HOUR } from "./pricing.js";

type Owner = { id: string; name: string; email: string };
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const live = ["reserved", "payment_confirmed", "host_connected", "game_launched", "player_connected", "active"];
function secret(value: unknown) {
  if (typeof value !== "string" || !secretPattern.test(value)) throw new AppError(400, "Invalid sign-in request. Open Sign in in the Host app again.");
  return value;
}
function valid(row: any) {
  if (!row || row.consumed_at || new Date(row.expires_at).getTime() <= Date.now()) {
    throw new AppError(410, "This sign-in request expired or was already completed. Open Sign in in the Host app again.");
  }
}

export function registerHostSignin(app: FastifyInstance, requireUser: (request: FastifyRequest) => Promise<Owner>, disconnect: (id: string) => void) {
  app.post("/host/signin/start", { config: { rateLimit: { max: 30, timeWindow: "5 minutes" } } }, async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new AppError(400, "PC details required");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 100) throw new AppError(400, "PC name is required");
    let existingMachine: string | null = null, existingHash: string | null = null;
    if (body.machineId !== undefined) {
      if (typeof body.machineId !== "string") throw new AppError(400, "Invalid PC identity");
      const credential = request.headers.authorization?.replace(/^Bearer /, "");
      if (!credential || !secretPattern.test(credential)) throw new AppError(401, "Host credential required");
      const found = await pool.query("SELECT id FROM machines WHERE id::text=$1 AND agent_token_hash=$2", [body.machineId, tokenHash(credential)]);
      if (!found.rowCount) throw new AppError(401, "Reconnect this PC from the host dashboard");
      existingMachine = body.machineId; existingHash = tokenHash(credential);
    }
    const requestToken = token(), pollToken = token();
    await pool.query("DELETE FROM host_device_signins WHERE expires_at<now()-interval '1 day'");
    const created = await pool.query(`INSERT INTO host_device_signins(id,request_hash,poll_hash,pc_name,existing_machine_id,existing_token_hash)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING expires_at`, [randomUUID(), tokenHash(requestToken), tokenHash(pollToken), name, existingMachine, existingHash]);
    reply.header("Cache-Control", "no-store");
    return { browserUrl: `https://p2playr.com/host/signin?request=${requestToken}`, pollToken, expiresAt: created.rows[0].expires_at };
  });
  app.post("/host/signin/details", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const body = request.body as { request?: unknown };
    const found = await pool.query("SELECT pc_name,expires_at,consumed_at,approved_owner_id FROM host_device_signins WHERE request_hash=$1", [tokenHash(secret(body?.request))]);
    valid(found.rows[0]); reply.header("Cache-Control", "no-store");
    return { pcName: found.rows[0].pc_name, expiresAt: found.rows[0].expires_at, approved: Boolean(found.rows[0].approved_owner_id) };
  });
  app.post("/host/signin/approve", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const owner = await requireUser(request);
    const body = request.body as { request?: unknown };
    await transaction(async client => {
      const found = await client.query("SELECT * FROM host_device_signins WHERE request_hash=$1 FOR UPDATE", [tokenHash(secret(body?.request))]);
      const row = found.rows[0]; valid(row);
      if (row.approved_owner_id && row.approved_owner_id !== owner.id) throw new AppError(409, "This request was already connected to another account");
      if (row.existing_machine_id) {
        const machine = await client.query("SELECT owner_id,agent_token_hash FROM machines WHERE id=$1", [row.existing_machine_id]);
        if (machine.rows[0]?.owner_id !== owner.id || machine.rows[0]?.agent_token_hash !== row.existing_token_hash) {
          throw new AppError(403, "Sign in with the account that owns this PC");
        }
      }
      await client.query("UPDATE host_device_signins SET approved_owner_id=$1 WHERE id=$2", [owner.id, row.id]);
    });
    reply.header("Cache-Control", "no-store"); return { ok: true };
  });
  // Allow multiple students to connect behind the same campus NAT. Per-request
  // secrets are unguessable, expire quickly and never appear in the browser.
  app.post("/host/signin/poll", { config: { rateLimit: { max: 360, timeWindow: "1 minute" } } }, async (request, reply) => {
    const body = request.body as { pollToken?: unknown };
    const result = await transaction(async client => {
      const found = await client.query("SELECT * FROM host_device_signins WHERE poll_hash=$1 FOR UPDATE", [tokenHash(secret(body?.pollToken))]);
      const row = found.rows[0]; valid(row);
      if (!row.approved_owner_id) return null;
      const credential = token(), machineId = row.existing_machine_id || randomUUID();
      if (row.existing_machine_id) {
        const machine = await client.query("SELECT owner_id,agent_token_hash FROM machines WHERE id=$1 FOR UPDATE", [machineId]);
        if (machine.rows[0]?.owner_id !== row.approved_owner_id || machine.rows[0]?.agent_token_hash !== row.existing_token_hash) throw new AppError(409, "This PC's connection changed. Sign in again.");
        const active = await client.query("SELECT 1 FROM sessions WHERE machine_id=$1 AND status=ANY($2::text[]) LIMIT 1", [machineId, live]);
        if (active.rowCount) throw new AppError(409, "End the current game session before reconnecting this PC");
        await client.query("UPDATE machines SET agent_token_hash=$1 WHERE id=$2", [tokenHash(credential), machineId]);
      } else {
        await client.query(`INSERT INTO machines(id,owner_id,name,public_host_name,gpu,base_price_per_hour_paise,base_rate_coin_units_per_hour,agent_token_hash)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [machineId, row.approved_owner_id, row.pc_name, `Host #${machineId.slice(0,6).toUpperCase()}`, "Checking this PC", DEFAULT_HOST_RATE_COIN_UNITS_PER_HOUR, DEFAULT_HOST_RATE_COIN_UNITS_PER_HOUR, tokenHash(credential)]);
      }
      const owner = await client.query("SELECT id,name,email FROM users WHERE id=$1", [row.approved_owner_id]);
      await client.query("UPDATE host_device_signins SET consumed_at=now() WHERE id=$1", [row.id]);
      return { machineId, apiUrl: "https://p2playr.com", agentToken: credential, account: owner.rows[0] as Owner };
    });
    reply.header("Cache-Control", "no-store");
    if (!result) { reply.code(202); return { state: "pending" }; }
    disconnect(result.machineId); return result;
  });
}
