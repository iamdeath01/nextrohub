import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { assertIntegrationDatabaseIsolated, pool, transaction } from "./db.js";

const migrations = ["001_initial", "002_public_host_name", "003_personal_play", "004_shared_personal_games", "005_rebrand_starter_game", "006_coin_ledger", "007_coin_ledger_hardening", "008_database_api_boundary", "009_game_title_scope", "010_account_recovery", "011_coin_economy", "012_host_pairing_codes", "013_offline_gameplay_mode", "014_community_publication", "015_signup_coin_issuance", "016_fixed_session_coin_pricing", "017_existing_account_coin_balances", "018_host_device_signin"];

try {
  if (process.env.P2PLAY_INTEGRATION_DB === "1") await assertIntegrationDatabaseIsolated();
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(91827364)");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const version of migrations) {
      const existing = await client.query("SELECT version FROM schema_migrations WHERE version = $1", [version]);
      if (existing.rowCount === 0) {
        const path = fileURLToPath(new URL(`../migrations/${version}.sql`, import.meta.url));
        await client.query(await readFile(path, "utf8"));
        await client.query("INSERT INTO schema_migrations(version) VALUES ($1)", [version]);
      }
    }
    await client.query("UPDATE games SET title='P2Playr Starter Game' WHERE id=$1 AND title IN ('P2Play Demo Game','P2Play Starter Game')", ["00000000-0000-4000-8000-000000000001"]);
  });
  console.info("Database migrations complete");
} finally {
  await pool.end();
}
