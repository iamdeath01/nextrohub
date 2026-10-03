# P2Playr API

Fastify control plane for accounts, machine listings, matchmaking, reservations, WebRTC signalling, usage metering, and payments. PostgreSQL is required. Video, audio, and player input travel over browser-to-host WebRTC, not through this API.

## Local setup

From the repository root, run `pnpm install`, start the PostgreSQL service in `infra/compose.yaml`, then run `pnpm --dir apps/api migrate` and `pnpm dev:api`. The API listens on port 4000 by default. `GET /health` checks the process; `GET /ready` checks PostgreSQL.

Migrations do not seed or publish a game catalog. Public listings require an existing rights-cleared, offline-playable title and a paired host that has actually installed it; private owner titles remain private unless the title is rights-cleared and the owner explicitly shares it free. Integration tests create their own free-game fixture in a disposable database schema.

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
| `MOCK_PAYMENTS` | Enable local-only mock checkout for paid cleared games; defaults on outside production only when Razorpay key is absent | automatic |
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

1. Player signs up via `POST /auth/register`; the API issues a 30-day HTTP-only `p2play_session` cookie.
2. Host owner creates a machine via `POST /host/machines` and receives a one-time machine-scoped `agentToken`. The token is stored only as a SHA-256 hash. `POST /host/machines/:id/agent-token/rotate` replaces it if lost. Listings show a public alias (`Host #ABC123` by default), never the owner's email.
3. Agent uses the token to register installation ID, heartbeat, toggle hosting, connect `/ws/host?machineId=...` with `Authorization: Bearer <token>`, and send session status. It checks the agent-authenticated `/host/machines/:id/agent-status` endpoint before reconnecting so a dashboard STOP is respected. Executable paths remain only in the agent's local installation-ID mapping.
4. Player gets cleared games at `GET /games`, available hosts at `GET /games/:id/hosts`, reserves with `POST /sessions/reserve`, then gets an order from `POST /sessions/:id/payment/order`.
5. For the seeded Starter Game, order `mode` is `free` and `POST /sessions/:id/payment/free` starts play with zero charge. For paid cleared titles, `mode` is `razorpay` and server verification requires a matching captured INR payment; local development may use `mode: mock` and `POST /sessions/:id/payment/mock`. `POST /sessions/:id/payment/coins` is an internal-credit option and requires sufficient wallet balance.
6. Browser connects `/ws/player?sessionId=...` using its cookie. The server tells the host `session_start` with installation ID and ICE servers. Browser sends `offer`, host returns `answer`, and either peer sends `ice` with SDP or ICE candidate fields under `payload`.
7. Host advances `host_connected` → `game_launched` → `player_connected`. The authenticated player reports `playback_ready` only after decoded video is playing; the backend then starts the usage clock. Host status messages cannot start billing. Player ending early pays for actual seconds, capped at prepaid time; unused prepay is refunded. Host fault, host stop, connection failure, or host heartbeat loss causes a full refund and zero payout.

Pricing uses the host's ₹10–₹50 hourly base, increases 5% per confirmed session for the same game within 15 minutes, and caps surge at 20%. Unpaid reservations do not affect price. The server freezes the quote when it reserves a machine. `activePlayers`, surge, and estimated host earnings are exposed to the browser. The Starter Game is always free. Amounts below Razorpay's ₹1 minimum are rounded in the player's favor: very short play is fully refunded, and a sub-₹1 unused balance is raised to a ₹1 refund. Platform commission is zero; provider fees and taxes require a separate commercial decision.

Razorpay Route transfers are created **after** usage finalization and any refund, using only an admin-approved linked account ID. An administrator sets it through `POST /admin/hosts/:userId/payout-account`. If no account is approved, cash earnings stay pending. Provider approval, KYC, payment capture settings, UPI enablement, and the intended transfer hold policy are required before live paid play. Refunds and transfers are looked up by session note before creation to support retries after timeouts.

## Internal coins

`GET /coins/wallet` returns the authenticated user's `balanceUnits`, `totalEarnedUnits`, `scale: 100`, and recent ledger entries. One displayed coin is 100 integer units; the locked session quote maps paise to units at 1:1. This is an internal credit convention, not a cash-value promise. `POST /coins/transfer` accepts `{ recipient, amountUnits, idempotencyKey }`, where `recipient` is an account UUID or exact email. `POST /sessions/:id/payment/coins` debits the reservation amount atomically; on finalization unused units return to the player and measured usage credits the host. Transfers, grants, and session settlement are idempotent. There is no user top-up or cash redemption. An operator can issue a documented pilot grant through `POST /admin/coins/grant` with `{ userId, amountUnits, reason, idempotencyKey }` and `x-admin-token`; grants are audited and require a unique UUID idempotency key.

## Validation

`pnpm --dir apps/api build` typechecks; `pnpm --dir apps/api test` runs database-free checks for pricing, reservation gating, signature/capture validation, payment replay, lifecycle, coins, and boot. Set `P2PLAY_INTEGRATION_DB=1` and run the API integration tests against a migrated PostgreSQL instance to test free Starter Game, paid mock proration, rights gates, duplicate reservations, WebSocket signalling, host-fault refunds, and coin transfer/usage settlement. Before a public paid launch, run an end-to-end Razorpay test against provider test credentials, including duplicate webhook delivery, checkout/webhook race, host timeout refund, partial-usage refund, and Route transfer reconciliation. The provider scenarios are not verified by the local suite.
