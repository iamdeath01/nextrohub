# API integration audit correction

The first rerun was **not isolated**. Supabase's session pooler ignored the connection URL `options` search-path setting; a read-only connection using the same transformed URL reported `current_schema() = public`. The first suite therefore used the live public schema. The earlier claim that this run used an isolated schema is withdrawn.

The one empty audit schema created during that attempt was checked for classes, functions, types, collations, operators, text-search objects, and conversions; all counts were zero. It was removed with an exact quoted `DROP SCHEMA` statement without `CASCADE`.

At that time, the public schema already had migration markers 001 through 010, so no migration body was applied. The migrator's unconditional legacy-title rename statement did run. The legacy ID `00000000-0000-4000-8000-000000000001` currently reads `P2Playr Starter Game` with pending rights; the pre-run title could not be verified from the available backup tooling.

The coin integration test left its fixtures because it assumes the entire test schema is dropped afterward. A read-only inventory identified 4 test accounts (including its RLS canary), 2 machines, 5 games, 4 installations, 1 settled session, 1 grant, 1 transfer, and 6 coin-ledger rows. The exact row IDs are preserved privately at `C:\Users\upgra\.p2play\audit\api-integration-public-footprint-20261001.json`.

The root-authorized quarantine disabled those exact test accounts, machines, installations, and games. Postcheck confirms zero fixture auth sessions, zero enabled fixture hosts/installations, zero catalog-eligible fixture games, and no live fixture sessions. The ledger remains immutable and untouched: 6 rows, 2,000 units net, 1 grant, and 1 transfer. Postcheck counts are stored at `C:\Users\upgra\.p2play\audit\api-integration-quarantine-20261001.json`.

The integration harness now fails closed unless `P2PLAY_INTEGRATION_DB=1`, `NODE_ENV` is not production, and `DATABASE_URL` names a localhost database matching `p2play_test_*`. Migration and each database integration test verify the connected database and schema with a read-only query before writes. A fresh portable local PostgreSQL cluster and dedicated database passed the full API suite: 29 passed, 0 failed, 0 skipped. The local server is stopped; its data is retained under this audit directory.

Read-only production checks after quarantine confirm migrations through 010, RLS enabled on all 13 application tables, no table privileges for `anon` or `authenticated`, and zero invalid coin balances. The actual host account is outside the fixture IDs and its coin balance is 0 units. The prior RE9 session `d2438709…` is settled with `player_end`; a separate live RE9 session was active on the same real machine during the final check and is not a test fixture.
