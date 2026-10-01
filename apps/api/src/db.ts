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
