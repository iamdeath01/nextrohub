# P2Playr

P2Playr is a peer-to-peer game hosting and rental platform. A player can stream an available game from a community Windows PC to a browser; a direct WebRTC connection is preferred when possible, with a web relay fallback. Players choose Phone or PC controls. Hosts can earn coins from coin-funded sessions, players can spend or transfer coins, and the wallet records coin activity. Coins have no cash purchase, redemption, or withdrawal route.

## Implemented in v1

- Community games are browsable without signing in. Any player account can book a published title on another person's available PC with coins; only hosts need to connect a PC. Sign-up, sign-in, host selection, and 15/30/60-minute reservations are supported.
- Phone and PC play modes. Phone mode provides touch controls and recommends landscape; PC mode uses keyboard and mouse. Connected gamepads are also supported where the host can provide them.
- A Windows Host desktop app with pairing, local Steam/Epic discovery, and exact executable selection. Discovery is local and does not grant streaming rights. Imports stay private until the owner explicitly publishes each validated offline title from the host dashboard. Publication approves use of the host's current Windows/game profile while idle; it does not mark publisher rights as cleared. Blocked titles cannot be published.
- Coin quotes combine the host rate, an operator-reviewed game-value benchmark where available, and recent paid demand relative to ready supplier capacity. Paid sessions credit 90% of billed coins to the host and 10% to the finite treasury. Starter coins require an email-bound, one-time invite; registration alone creates no coins.
- Automatic aspect-preserving stream sizing from the actual game frame. Unrecognized games keep their native display mode and window size to avoid clipping a fullscreen render surface; RE9 has a narrow reversible display profile. Some games require their own Windowed or Borderless setting; compatibility is checked per title.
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
4. Build the Windows host with `powershell -ExecutionPolicy Bypass -File scripts/package-host.ps1` (Rust/Cargo and Inno Setup 6 required). The checked-in package is `v0.1.0-80a90c2defe9bfbf`, built from host source commit `3c8a14fca79e9dac75ce26fff09ca724da5203e6`; it includes a per-user installer, portable EXE, ZIP, README, and SHA-256 manifest in the website downloads folder. The installer is unsigned. Render builds the site from the checked-in repository source with a frozen pnpm lockfile; downloads are included from `apps/web/public/downloads`, not fetched from an archive.
5. Sign in, open **Host offline games**, register and pair a machine, then import and test an installed offline title. Games initially stay private; select **Publish for community play** on the website to offer that title to other player accounts. Publishing requires your enabled installation and game-account/desktop consent, and does not supply streaming rights. Windows 11, a supported NVIDIA GPU/driver, and compatible FFmpeg capture/encoding components are required. The app includes no games.
6. From a browser, choose a listed game with an available PC, pick a duration and Phone or PC mode, then start a session. The browser player needs no install.

The Steam/Epic scan only finds local installations; it neither grants rights nor automatically publishes them. Compatibility, launch, capture, resolution handling, and anti-cheat behavior vary by title and host. VALORANT is not supported. Use a dedicated standard Windows account without personal files; the current process/job setup is not a security sandbox.

## Campus deployment

The production package in [render.yaml](render.yaml) builds the static site and runs the Fastify/WebSocket API on one origin, `https://p2playr.com`. Render applies database migrations at startup. Set its `DATABASE_URL` to the Supabase Session pooler URL as a secret and its `ADMIN_TOKEN` to the locally saved value in `C:\Users\upgra\.p2play\credentials.txt`. The P2Playr domain is hosted by Render with DNS managed at GoDaddy. See the [deployment plan](infra/DEPLOYMENT_PLAN.md) and [launch status](infra/LAUNCH_STATUS.md).

The live API check reported runtime repair build `e5ca62a`; `/ready` succeeded, coins were enabled, and cash checkout was disabled. The exact stable and versioned host downloads match the release manifest. Final deployment details are recorded in [the production audit report](artifacts/production-audit-20261001/REPORT.md). The current Windows package is release `v0.1.0-80a90c2defe9bfbf`, built from host source commit `3c8a14fca79e9dac75ce26fff09ca724da5203e6`; its EXE SHA-256 is `1ca1fcc3346597548d18a046b80b53b5f197ee471228f45a6401eb1f5894eeb6` and installer SHA-256 is `eeb21c30c96f34e4b687dca42d63cc319c198c55380110bcea7e97f407bf564f`. Installer upgrade exited successfully and preserved the protected host configuration byte-for-byte. The installed GUI selected RE9, passed its test, and hosted it. Verification passed 25 standalone API tests (3 database-dependent tests skipped in that run), 29/29 tests against a dedicated local PostgreSQL database, 28 web tests, typecheck, production static export, and 33 Rust host tests. Read-only live Supabase checks found RLS enabled on all 13 application tables, no table privileges for `anon` or `authenticated`, and no invalid coin balances. Earlier API test isolation reporting was corrected in [the audit correction](artifacts/production-audit-20261001/api-integration-isolation-correction.md). The session below used desktop Chromium on the same PC through public HTTPS and the phone UI; it is not physical-phone, WAN-path, or end-to-end latency certification. Render requires dedicated `TURN_URLS` and `TURN_SHARED_SECRET` configuration; external TURN/NAT paths remain unverified. Render's free service can sleep when unused, so first requests may be delayed.

## Measured local checks

- A complete RE9 session on release `v0.1.0-80a90c2defe9bfbf` ended normally at the 15-minute limit. The database records 907 seconds, `time_limit`, free play, and no outstanding reservation. Remote F/Y continued the saved game, Escape/B paused and resumed it, and the editable Y-to-ArrowDown mapping moved the menu and was restored to F.
- Direct WebRTC transitioned to the HTTPS relay after 11.4 seconds. The browser reported 854 seconds at 960×540 and 46 fps, with relay queue 0 bytes and 337 ms buffered ahead. The host stayed connected for the full session with one complete unsent fragment replaced and no host fault.
- The preceding `v0.1.0-31daa9fa9cd028d2` Phone-mode run had stopped after about seven minutes on a one-second `Relay upload cannot keep up ... deadline`. Release `v0.1.0-80a90c2defe9bfbf` uses an independent upload writer, a bounded initialization/latest-complete-fragment queue, keyframe-boundary skips, and a five-second final-stall limit; the full session above exercised this relay path.
- Browser geometry was checked at 852×394 landscape and 394×852 portrait; Fit showed the complete frame in both orientations.
- VALORANT was launched manually through Riot Play and reached its PC menu. No remote stream or input-compatibility test was performed. P2Playr does not bypass Vanguard or claim VALORANT compatibility.
- The stream test used desktop Chromium on the same PC over public HTTPS with the phone UI. It does not certify a physical phone, external client WAN/TURN/NAT paths, or glass-to-glass latency. The live catalog snapshot showed zero available public RE9 hosts; public listings remain subject to verified game-sharing rights.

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


Final deployed PC-mode check (e5ca62a): actual RE9 at 1280x720 with no touch overlay. Capture mouse focused the video; remote keyboard F opened Main Story/Continue and Escape returned to the main menu. IAB rejected pointer lock and the UI showed its absolute mouse fallback. The matching viewport retained the full frame. Persistent login survived reload; web/API identity and source manifest matched. The session ended manually and the installed host remains enabled. This does not certify physical phones, external networks or protected titles.
