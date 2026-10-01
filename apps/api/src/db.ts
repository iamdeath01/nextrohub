import pg, { type PoolClient } from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const databaseUrl = new URL(process.env.DATABASE_URL ?? "postgres://p2play:p2play@localhost:5432/p2play");
const supabaseHost = databaseUrl.hostname.endsWith(".pooler.supabase.com") ||
  databaseUrl.hostname.endsWith(".supabase.co");

if (supabaseHost) {
  databaseUrl.searchParams.delete("sslmode");
  databaseUrl.searchParams.delete("sslrootcert");
}

export const pool = new pg.Pool({
  connectionString: databaseUrl.toString(),
  ssl: supabaseHost ? {
    ca: readFileSync(fileURLToPath(new URL("../certs/prod-ca-2021.crt", import.meta.url)), "utf8"),
    rejectUnauthorized: true,
    servername: databaseUrl.hostname
  } : undefined
});

export function isSafeIntegrationDatabaseUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    const database = decodeURIComponent(url.pathname.slice(1));
    return ["postgres:", "postgresql:"].includes(url.protocol) &&
      ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) &&
      /^p2play_test_[a-z0-9_]{1,48}$/.test(database);
  } catch {
    return false;
  }
}

if (process.env.P2PLAY_INTEGRATION_DB === "1" &&
    (process.env.NODE_ENV === "production" || !isSafeIntegrationDatabaseUrl(process.env.DATABASE_URL))) {
  throw new Error("P2PLAY_INTEGRATION_DB is restricted to an explicitly named localhost p2play_test_* database");
}

export async function assertIntegrationDatabaseIsolated(): Promise<void> {
  if (process.env.P2PLAY_INTEGRATION_DB !== "1" || process.env.NODE_ENV === "production" ||
      !isSafeIntegrationDatabaseUrl(process.env.DATABASE_URL)) {
    throw new Error("Database integration tests require an explicitly named localhost p2play_test_* database");
  }
  const result = await pool.query("SELECT current_database() AS database, current_schema() AS schema");
  const expectedDatabase = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
  if (result.rows[0]?.database !== expectedDatabase || !/^p2play_test_[a-z0-9_]{1,48}$/.test(result.rows[0]?.database ?? "") ||
      result.rows[0]?.schema !== "public") {
    throw new Error("Refusing database integration test: active database does not match its isolated localhost target");
  }
}

let poolClose: Promise<void> | undefined;

export function closePool(): Promise<void> {
  poolClose ??= pool.end();
  return poolClose;
}

export async function transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
