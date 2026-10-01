# P2Playr launch status

Last checked: 2026-10-01 (Asia/Kolkata). Read-only live checks were performed for this revision; the current source revision is not yet deployed.

## Live service

- The live build endpoint reports version `47febf4`; `https://p2playr.com/ready` returned `{"ok":true}`.
- The public catalog contains Resident Evil Requiem with **zero available hosts** in the 2026-10-01 snapshot. This is the baseline; no root production host agent is running or available yet.
- Supabase Postgres project `iqsnbohctkkrjyjebtpf` stores P2Playr users, sessions, machines, installations, bookings, payments, and session state. The API owns the sign-in session cookie; it is not Supabase Auth. Deployment credentials stay outside Git.
- No root production host agent is running. Local host binaries and media tests do not make a PC available to the live catalog.
- Render's free service can sleep when idle. `render.yaml` requires operator-provided `TURN_URLS` and `TURN_SHARED_SECRET` as unsynchronized secrets; no shared public TURN fallback is configured. Dedicated TURN/NAT paths have not been certified from real external networks. Direct WebRTC is attempted first; the browser can fall back to the relay.
- The Windows Host app now has a desktop GUI for pairing and local Steam/Epic discovery. It scans installed titles, then asks the host to select the exact executable. Discovery is read-only and does not establish ownership, create a public listing, or grant streaming rights. A private catalog entry is created separately; sharing requires rights clearance.
- The coin wallet supports balance, ledger history, transfers, and coin-funded session settlement. Coin-funded hosts earn coins; fiat sessions use the separate fiat earnings path. There is no coin purchase/top-up, cash conversion, or withdrawal endpoint.
- The checked-in Windows package is release `v0.1.0-b998377a443907e8`; its portable EXE, ZIP, installer, README, and SHA-256 manifest were built from the audited host source digest. The installer is unsigned. Render builds the web app from the checked-in repository using `pnpm install --frozen-lockfile`; downloads are served from `apps/web/public/downloads`, not fetched from source archives.

## Phone and PC player

- The checkout flow now offers **Phone** and **PC** before starting a session. Phone mode shows touch controls and tries fullscreen/landscape where the browser supports it. PC mode uses keyboard and mouse without the touch overlay.
- Portrait keeps the game visible and shows a small rotate hint. The game's aspect ratio remains intact, with black bars when the phone shape does not match the game.
- The video stage now measures the intrinsic frame, player bounds, visual viewport, fullscreen/orientation changes, and iOS safe areas. Phone controls follow the visible game picture. Fit is the default; Fill is optional and crops edges. Taps in letterbox bars are ignored.
- Phone mode requests a 40 ms WebRTC buffer where supported. Its H.264 stream uses Baseline profile at up to 720p/5 Mbps with encoder lookahead disabled; the player reports actual jitter-buffer, decoder, bitrate, and route stats. End-to-end latency still needs a real phone/network measurement.
- Connection Details reports the measured frame and rendered picture geometry, buffer-ahead, relay queue bytes/age, dropped frames, decode time, RTT/loss/jitter when available, and active transport. Jitter-buffer cumulative averages are labeled as averages. WebRTC input RTT is reported separately from glass-to-glass latency.
- Direct WebRTC remains the preferred transport. Relay media is sent as complete fragmented-MP4 units with explicit sync/keyframe boundaries. The player bounds queued bytes and age, recovers only at a valid sync unit, and seeks toward live; the server retains slow-client protection. Replaceable pointer/gamepad snapshots use an unordered data channel and coalesce, while button/key transitions stay ordered and reliable.
- Pointer clicks map against the measured rendered picture and host game-client rectangle; taps outside the picture do nothing. Relative mouse movement remains available under desktop pointer lock. Held inputs release on blur, cancellation, and disconnect.
- Authentication uses an HttpOnly, 30-day session cookie. Registration displays a one-time recovery code; only its hash is stored. Signed-in users can rotate it after confirming their current password. Recovery consumes the code, resets the password, revokes older sessions, and issues a new code while signing in. No recovery email is sent; users must copy and store the code outside the browser. Web auth requests are serialized so an older cookie-changing response cannot overwrite a later account action; failed mutations re-read `/auth/me` to reconcile the actual cookie.
- Replaceable pointer/gamepad updates use bounded latest-state slots, while keyboard/mouse transitions remain ordered. Sequenced `release_all` barriers clear stale state and reject delayed packets from before blur/disconnect, including packets that arrive out of order.

## Host sizing and latency changes

- At launch, the host reads the monitor containing the game window, selects the largest supported 16:9 client size that fits up to 1920×1080, adds a standard Windows border, centers the window, and retries during startup if the game resets it. Games may override window sizing or require their own display setting.
- The Windows host uses shorter H.264 keyframe intervals and a faster scaling filter. The relay also uses shorter keyframe segments. These reduce avoidable encoder and player buffering; a controlled before/after network latency measurement has not been run.

## Local game checks

- Resident Evil Requiem was tested in loopback Chromium over direct WebRTC at 1280×720 for about 289 seconds: 17,355 frames, zero reported dropped frames, and remote input reached the options menu.
- A separate RE9 loopback relay/WebSocket session over local HTTP ran at 960×540 for 179 seconds: 10,213 decoded frames and 13 dropped frames. The final sample showed zero queued bytes and zero skipped segments. An AAC-LC 48 kHz stereo audio sample was verified.
- These are loopback Chromium measurements on the development PC. The relay check was local HTTP/WebSocket, not public HTTPS/WAN. They do not establish phone behavior, public-network latency, cross-network reliability, TURN/NAT traversal, or long-session stability. Earlier RE9 runs crashed with Windows exception `0xc000001d`; this was not reproduced by the latest loopback sessions.
- The normal Riot Client VALORANT launch check did not produce a VALORANT window within 60 seconds, so there was no game stream to test. Riot says VALORANT does not support cloud gaming or virtual machines. The API now rejects public sharing of a personal game titled VALORANT; P2Playr does not bypass Vanguard.

## Release and remaining limits

- Local checks passed on the current source revision: web typecheck, 21 web tests, production static-export build, API build, API isolated-database tests (23/23, zero skips), Rust host tests (25/25), Windows host checks, and the loopback RE9 measurements above. Isolated PostgreSQL tests confirmed Supabase `anon` and `authenticated` roles have no application-table privileges. The current source revision is awaiting final package generation and deployment.
- The production-only pnpm audit against `https://registry.npmjs.org` initially found eight advisories (three high, five moderate) in `postcss@8.4.31` and `@fastify/static@8.3.0`. The workspace now pins PostCSS to `8.5.28` and updates `@fastify/static` to `10.1.5`; the refreshed lockfile audit reports **no known vulnerabilities**. API and web builds, tests, and the static export were rerun after the dependency update.
- Before calling phone support verified, test on a physical iPhone Safari and Android browser over Wi-Fi and mobile data. Compare touch-to-visible response on the same host/network before and after; RTT alone does not establish stream latency. Validate direct WebRTC and forced relay separately under controlled bandwidth, jitter, and loss.
- Phone controls emulate keyboard/mouse/gamepad input; there is no universal PC-game-to-mobile emulator. The game's own input support and anti-cheat restrictions still apply. Exclusive-fullscreen and protected games may not work.
- The wallet is an internal coin ledger only: no coin top-up, cash conversion, or withdrawal. Real-money checkout and host payouts require an enabled gateway, approved business/host payout setup, verified charge/refund/payout flows, and rights-cleared titles.
- Public game sharing requires verified streaming rights. The local Steam/Epic scanner does not confirm ownership or permissions; VALORANT remains unsupported.
- Do not treat the current host process/job-object setup as a security sandbox for arbitrary third-party executables. Use a dedicated non-admin Windows account with no personal files for hosting. Strong Windows isolation and anti-cheat compatibility checks remain launch gates.
