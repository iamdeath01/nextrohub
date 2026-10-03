# P2Playr API

Fastify control plane for accounts, machine listings, matchmaking, reservations, WebRTC signalling, usage metering, and payments. PostgreSQL is required. Video, audio, and player input travel over browser-to-host WebRTC, not through this API.

## Local setup

From the repository root, run `pnpm install`, start the PostgreSQL service in `infra/compose.yaml`, then run `pnpm --dir apps/api migrate` and `pnpm dev:api`. The API listens on port 4000 by default. `GET /health` checks the process; `GET /ready` checks PostgreSQL.

Migrations do not seed or publish a game catalog. Public listings require an offline-playable title and a paired host that has installed it. Shared nonpersonal titles must be rights-cleared; an owner may also publish a personal title for community play, subject to its publication and rights status. Integration tests create fixtures only in an explicitly named disposable database.

## Offline gameplay policy

Every game stores `gameplayMode` as `unknown`, `offline`, or `online`. The migration classifies known offline titles (RE9 / Resident Evil Requiem, A Plague Tale: Requiem, PRAGMATA, and The Sims 4) and known online titles (Warframe and VALORANT). New unrecognized personal titles stay out of playable lists until their owner confirms offline support with `offlinePlayable: true` when creating the title or with `PATCH /me/games/:id`. `GET /me/games?includePending=1` returns offline and unknown personal titles so the owner can confirm one. Host imports may omit the flag only for recognized offline titles. Known online titles cannot be opted into offline play.

Public game discovery, host quotes, and reservations use the stored mode. Online personal installations are disabled by the migration, while their game rows are hidden from the normal personal library. Owners can inspect hidden rows with `GET /me/games?includeHidden=1` and reverse the hide with `PATCH /me/games/:id` and `{ "libraryHidden": false }`; this does not make an online title playable. Sessions, coin ledger entries, and history remain intact.

## Configuration

| Variable | Purpose | Local default |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL connection URL | `postgres://p2play:p2play@localhost:5432/p2play` |
| `API_PORT` | Listen port | `4000` |
| `API_HOST` | Bind address; use loopback behind the reverse proxy | `127.0.0.1` |
| `WEB_ORIGIN` | Exact browser origin allowed for CORS and player WebSocket | `http://localhost:3000` |
| `P2PLAY_SERVE_SITE` | Serve the exported website from `apps/web/out` on this API origin | unset |
| `TRUST_PROXY` | Set `true` only behind the trusted HTTPS campus reverse proxy | `false` |
| `NODE_ENV` | Set `production` on public deployment; disables mock checkout and enables secure cookies | unset |
| `MOCK_PAYMENTS` | Legacy compatibility setting; it does not enable new cash or mock checkouts | automatic |
| `COIN_PRICING_MODE` | Shared coin session pricing policy; currently only `fixed_per_session` is supported | `fixed_per_session` |
| `COIN_SESSION_PRICE_UNITS` | Flat shared-session price in integer units (100 units = 1 coin) | `500` (5 coins) |
| `RAZORPAY_KEY_ID` | Razorpay Checkout public key and API Basic Auth ID | unset |
| `RAZORPAY_KEY_SECRET` | Razorpay API Basic Auth secret and checkout signature secret | unset |
| `RAZORPAY_WEBHOOK_SECRET` | Secret for raw-body `X-Razorpay-Signature` verification | unset |
| `ADMIN_TOKEN` | Secret for rights-clearance and approved Route-account admin endpoints | unset; admin endpoints disabled |
| `STUN_URLS` | Comma-separated STUN URLs | `stun:stun.l.google.com:19302` |
| `TURN_URLS` | Comma-separated TURN/TURNS URLs served to peers | unset |
| `TURN_SHARED_SECRET` | coturn REST shared secret for expiring credentials | unset |
| `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN` | Cloudflare Realtime TURN key ID and private API token; server generates two-hour peer credentials | unset |
| `TURN_TEST_USERNAME`, `TURN_TEST_CREDENTIAL` | Static TURN login for the loopback-only local relay; ignored in production | unset |
| `FORCE_RELAY_ICE` | Force browser relay candidates in local tests; ignored in production | unset |
| `PLAYER_RECONNECT_GRACE_MS` | Time after player WebSocket closes before the API ends that session | `30000` |

In the prepared production layout, Render serves the exported website, API, and WebSocket signaling at `https://p2playr.com`. Build the website with `P2PLAY_STATIC_EXPORT=true` and `NEXT_PUBLIC_API_URL=/`; run the API with `P2PLAY_SERVE_SITE=true` and `WEB_ORIGIN=https://p2playr.com`. Set `TRUST_PROXY=true` only behind Render's trusted HTTPS proxy. The local Caddy proxy instead strips `/api` and serves both apps at `http://127.0.0.1:8080`.

## Main flow

1. Player signs up via `POST /auth/register`; signup, login, and account recovery issue a persistent, HTTP-only `p2play_session` cookie and matching 365-day database session. `/auth/me` renews a valid older session to 365 days when fewer than 335 days remain. Logout revokes the server-side session.
2. Host owner creates a machine via `POST /host/machines` and receives a one-time machine-scoped `agentToken`. The token is stored only as a SHA-256 hash. `POST /host/machines/:id/agent-token/rotate` replaces it if lost. Listings show a public alias (`Host #ABC123` by default), never the owner's email.
3. Agent uses the token to register installation ID, heartbeat, toggle hosting, connect `/ws/host?machineId=...` with `Authorization: Bearer <token>`, and send session status. It checks the agent-authenticated `/host/machines/:id/agent-status` endpoint before reconnecting so a dashboard STOP is respected. Executable paths remain only in the agent's local installation-ID mapping.
4. Player gets games at `GET /games`, available hosts at `GET /games/:id/hosts`, then reserves one of the supported 15, 30, or 60 minute durations with `POST /sessions/reserve`. The returned quote includes the fixed session price and exact hold amount.
5. Shared play uses `POST /sessions/:id/payment/coins` and requires enough wallet balance. A reservation on the player's own PC costs zero and uses `POST /sessions/:id/payment/order` followed by `POST /sessions/:id/payment/free`. Cash and mock checkout endpoints reject new payments.
6. Browser connects `/ws/player?sessionId=...` using its cookie. The server tells the host `session_start` with installation ID and ICE servers. Browser sends `offer`, host returns `answer`, and either peer sends `ice` with SDP or ICE candidate fields under `payload`.
7. Host advances `host_connected` → `game_launched` → `player_connected`. The authenticated player reports `playback_ready` only after decoded video is playing; this confirmation gates settlement. Shared play costs 5 coins per session regardless of its selected duration. Successful playback charges the full hold and credits the host the full 5 coins. If playback never becomes ready or the host is at fault, the hold is fully refunded and the host earns zero. Play on the player's own PC is free and cannot earn coins.

The current policy is a flat 500 coin units (5 coins) per shared session. The amount does not change with the selected duration; duration limits still control how long the session may run. The reservation stores its pricing mode and locked amount. Existing sessions without a pricing mode retain their locked legacy settlement behavior. `FREE_PLAY_ENABLED` is deprecated and ignored, including when set to `true`. See [COIN_PRICING.md](../../docs/COIN_PRICING.md) for the response fields and rollout settings.

Razorpay Route transfers are created **after** usage finalization and any refund, using only an admin-approved linked account ID. An administrator sets it through `POST /admin/hosts/:userId/payout-account`. If no account is approved, cash earnings stay pending. Provider approval, KYC, payment capture settings, UPI enablement, and the intended transfer hold policy are required before live paid play. Refunds and transfers are looked up by session note before creation to support retries after timeouts.

## Internal coins

`GET /coins/wallet` returns `balanceCoinUnits`/`balanceUnits`, `earnedCoinUnits`/`totalEarnedUnits`, `coinScale: 100`, and recent ledger entries. One displayed coin is 100 integer units; one shared session reserves 500 units. A successful session charges all 500 held units to the player and credits 500 units to the host. A failed launch refunds the whole hold. These are internal credits, not cash value. `POST /coins/transfer` accepts `{ recipient, amountCoinUnits, idempotencyKey }`, where `recipient` is an account UUID or exact email. Holds and settlement are atomic and idempotent. There is no user top-up or cash redemption. New accounts receive the existing 100-coin starter grant. An operator can issue a documented pilot grant through `POST /admin/coins/grant` with `{ userId, amountCoinUnits, reason, idempotencyKey }` and `x-admin-token`; grants are audited and require a unique UUID idempotency key.

## Validation

`pnpm --dir apps/api build` typechecks. `pnpm --dir apps/api test` runs database-free checks unless `P2PLAY_INTEGRATION_DB=1` is set with a local `p2play_test_*` database URL; the isolated integration suite covers fixed-price holds, successful host payouts, zero-playback refunds, idempotent settlement, insufficient balances, own-PC free play, community rights gates, WebSocket signaling, starter issuance, and persistent authentication-session renewal and revocation. Cash payment provider flows remain unverified and are disabled for new sessions.
