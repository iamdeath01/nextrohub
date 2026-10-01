# P2Playr

P2Playr is a peer-to-peer game hosting and rental platform. A player can stream an available game from a community Windows PC to a browser; a direct WebRTC connection is preferred when possible, with a web relay fallback. Players choose Phone or PC controls. Hosts can earn coins from coin-funded sessions, players can spend or transfer coins, and the wallet records coin activity. Coins have no cash purchase, redemption, or withdrawal route.

## Implemented in v1

- Sign-up and sign-in, a live game library, host selection, and 15/30/60-minute reservations for listed titles with available PCs.
- Phone and PC play modes. Phone mode provides touch controls and recommends landscape; PC mode uses keyboard and mouse. Connected gamepads are also supported where the host can provide them.
- A Windows Host desktop app with pairing, local Steam/Epic discovery, and exact executable selection. Discovery is local: it does not establish game ownership, create public listings, or grant streaming rights. A game must have a private catalog entry before an installation can be registered; public sharing requires rights review.
- Best-effort monitor-aware sizing for supported game windows, up to 1920×1080. Games can override it or require an in-game setting; there is no universal resolution fix or universal game compatibility layer.
- Coin wallet balance, activity ledger, person-to-person coin transfers, and coin-funded session settlement. Hosts earn coins only from sessions paid with coins; fiat payments use a separate earnings path. There is no coin purchase, cash value, cash withdrawal, or redemption feature.
- PostgreSQL-backed reservations and session state, one player per host, heartbeats, host stop, process cleanup, and quote snapshots. Hosts can be listed by public alias without exposing their email.
- Account recovery uses a one-time recovery code shown at registration. The code is stored as a hash; signed-in users can replace it after confirming their password. Recovery resets the password, revokes other sessions, and issues a replacement code. No recovery email is sent, so users must save the code outside the browser.
- Razorpay checkout and Route payout code exists, but real-money play remains gated on provider onboarding, tested charge/refund/payout flows, host payout accounts, and rights-cleared titles.

## Try it on this computer

Requirements: Windows 11, an NVIDIA NVENC GPU and current driver for hosting, Node.js 22+, pnpm 11, Rust/Cargo, PostgreSQL 17, and compatible FFmpeg with `gfxcapture`, `h264_nvenc`, and `libopus`. The host works from a standard, dedicated Windows account. See [host requirements](apps/host/README.md) and [API setup](apps/api/README.md).

On the prepared PC, start the local stack with `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\Start-LocalDemo.ps1` and open `http://127.0.0.1:8080`. It starts PostgreSQL, the site, API, and local relay, but does not start a host or supply a game. WebRTC tries a direct connection and falls back to the loopback relay. Stop the services with `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\Stop-LocalDemo.ps1`. The launcher expects development dependencies and portable PostgreSQL/Caddy binaries already prepared on this PC.

1. Install dependencies with `pnpm install`, start PostgreSQL with [the infrastructure Compose file](infra/compose.yaml), and run `pnpm --dir apps/api migrate`.
2. In separate terminals run `pnpm dev:api` and `pnpm dev:web`. Set `WEB_ORIGIN=http://127.0.0.1:8080` for the API when using the local proxy.
3. Start the [loopback TURN relay](infra/local-turn/README.md) and use its local API environment settings. Run Caddy with [the local proxy file](infra/Caddyfile.local), then open `http://127.0.0.1:8080`. This gives the website and API one origin, including their WebSockets.
4. Build the Windows host with `powershell -ExecutionPolicy Bypass -File scripts/package-host.ps1` (Rust/Cargo and Inno Setup 6 required). Release `v0.1.0-b998377a443907e8` includes a per-user installer, portable EXE, ZIP, README, and SHA-256 manifest in the website downloads folder. The installer is unsigned. Render builds the site from the checked-in repository source with a frozen pnpm lockfile; downloads are included from `apps/web/public/downloads`, not fetched from an archive.
5. Sign in, open **Host a PC**, register and pair a machine, then create a private catalog entry for a title. Install/open the Host app, scan the local Steam or Epic library, select the matching title and its actual executable, and test it before enabling hosting. The app does not include a game. Public sharing is available only after rights review. Windows 11, a supported NVIDIA GPU/driver, and compatible FFmpeg capture/encoding components are required.
6. From a browser, choose a listed game with an available PC, pick a duration and Phone or PC mode, then start a session. The browser player needs no install.

The Steam/Epic scan only finds local installations; it neither grants rights nor automatically publishes them. Compatibility, launch, capture, resolution handling, and anti-cheat behavior vary by title and host. VALORANT is not supported. Use a dedicated standard Windows account without personal files; the current process/job setup is not a security sandbox.

## Campus deployment

The production package in [render.yaml](render.yaml) builds the static site and runs the Fastify/WebSocket API on one origin, `https://p2playr.com`. Render applies database migrations at startup. Set its `DATABASE_URL` to the Supabase Session pooler URL as a secret and its `ADMIN_TOKEN` to the locally saved value in `C:\Users\upgra\.p2play\credentials.txt`. The P2Playr domain is hosted by Render with DNS managed at GoDaddy. See the [deployment plan](infra/DEPLOYMENT_PLAN.md) and [launch status](infra/LAUNCH_STATUS.md).

Release commit `db65138` is live. The live `/ready` check returned `{"ok":true}`, and `/platform/config` reports coins enabled with cash checkout disabled. The Windows installer passed first install, upgrade, uninstall, and reinstall; upgrade preserved the existing DPAPI-protected host configuration. Verification also passed 23 standalone API tests, the 25/25 isolated database API suite, 25 web tests, typecheck, and the production static-export build. RE9 measurements below are from loopback Chromium sessions on the development PC; production RE9 playback and real-device behavior have not been verified. They do not measure phone behavior, public-network latency, cross-network connectivity, or long-term stability. Render requires dedicated `TURN_URLS` and `TURN_SHARED_SECRET` configuration; TURN/NAT paths still need certification on external networks and devices. The local relay measurement is loopback HTTP/WebSocket, not public HTTPS/WAN. Render's free service can sleep when unused, so first requests may be delayed.

## Measured local checks

- RE9 direct WebRTC: 1280×720 for about 289 seconds; 17,355 frames and zero reported dropped frames. Remote input reached the options menu.
- RE9 loopback relay/WebSocket over local HTTP: 960×540 for 179 seconds; 10,213 decoded frames and 13 dropped frames. The final sample reported zero queued bytes and zero skipped segments.
- An AAC-LC, 48 kHz stereo audio sample was verified.
- All checks used loopback Chromium. They are not phone, Wi-Fi/mobile-data, public TURN/NAT, or end-to-end latency certification.

## Paid launch gates

Coins are internal, non-cash units. Players can transfer them and use them for sessions; hosts earn coins only when a session is funded with coins. There is no coin top-up, cash conversion, or withdrawal route. Real-money checkout and payouts require an approved gateway/business setup, enabled payment methods, approved host linked accounts, and verified charge, refund, and payout flows. Do not use a personal UPI ID as marketplace escrow.

The production dependency audit was rerun against the primary npm registry on 2026-10-01 after refreshing the lockfile; it reported no known vulnerabilities. Rerun it after dependency changes.

Steam, Riot, and other publishers' personal game licenses do not automatically allow commercial remote-play rental. Every shared/paid title needs checked streaming rights; local discovery does not establish ownership or permission. Riot says VALORANT does not support cloud gaming or virtual machines, so P2Playr does not list it as playable or bypass Vanguard.

The host's job object and temporary profile are **not a Windows security boundary**: a third-party EXE runs with the host account's file/network access. For now, use a dedicated non-admin Windows account with no personal data and only host games with appropriate rights. A separately verified isolation design is needed before offering arbitrary EXEs to unknown players. Anti-cheat and exclusive fullscreen games may also be incompatible with this capture path.

## Project layout

| Path | Purpose |
| --- | --- |
| `apps/web` | Student and host website, browser player |
| `apps/api` | Accounts, marketplace, sessions, payments, signalling |
| `apps/host` | Windows game host agent |
| `packages/protocol` | Shared message shapes |
| `infra` | PostgreSQL, TURN, reverse proxy configuration |

Run `pnpm build` and `pnpm test` for web and API checks. Run `cargo test --manifest-path apps/host/Cargo.toml` for host checks. These checks do not replace real-device, public-network, publisher-rights, payment-provider, or isolation validation.
