# P2Playr deployment

P2Playr streams a game from a Windows PC to a phone or browser through WebRTC. The public service handles accounts, reservations, and signaling. It does not run PC games in the cloud; the host PC must stay powered on and online.

## Production layout

| Part | Service | Purpose |
| --- | --- | --- |
| Website and API | One Render Web Service | Serve the exported P2Playr site, Fastify API, and WebSocket signaling from `https://p2playr.com`. The same origin makes secure login cookies work. |
| Database | Supabase Postgres | Store users, hashed passwords and session tokens, machines, game records, reservations, and payments. The database URL is a server secret. |
| Game stream | Host PC ↔ browser | Send H.264 video, Opus audio, and allowlisted inputs with WebRTC. |
| Fallback relay | Public TURN provider | Relay the stream when direct peer connection fails. This has not been provisioned. |
| DNS | GoDaddy | `p2playr.com` uses GoDaddy nameservers. Point its apex and `www` records at the Render service and verify TLS. |
| Preview | Netlify Drop | [nextrohub-preview.netlify.app](https://nextrohub-preview.netlify.app/) is a legacy interface preview. Render carries production because it serves both the site and API on one origin. |

The app uses its own email/password API and PostgreSQL tables; Supabase Auth is not required for this version. The Supabase project is live and migrated, and the production site and API are live on Render at `https://p2playr.com`.

## Deployment sequence

1. The Supabase project `iqsnbohctkkrjyjebtpf` is live and its migrations passed. Its **Session pooler** connection URL is saved outside Git in `C:\Users\upgra\.p2play\credentials.txt`. The API verifies TLS using Supabase's published CA certificate.
2. The existing free Render Web Service builds from the private GitHub repository and runs the blueprint in [render.yaml](../render.yaml). Sync blueprint changes after committing them. The Render build exports the site with `NEXT_PUBLIC_API_URL=/` and the start command reruns idempotent migrations before serving.
3. Set Render's `DATABASE_URL` and `ADMIN_TOKEN` secrets to the saved values. Set `WEB_ORIGIN=https://p2playr.com`, `P2PLAY_SERVE_SITE=true`, and `MOCK_PAYMENTS=false` as in the blueprint. Verify `/ready`, the site, signup/login, and WebSocket signaling on the deployed service.
4. The production domain is configured: Render serves `p2playr.com`, the GoDaddy apex A record points to `216.24.57.1`, and `www` points to `nextrohub.onrender.com` and redirects to the apex. GoDaddy's old `nextrohub.com` and `www.nextrohub.com` addresses have permanent HTTPS forwards to `p2playr.com`; allow cached DNS for the old `www` route to expire.
5. Provision a public TURN relay with short-lived credentials and configure `TURN_URLS` and `TURN_SHARED_SECRET`. Pair a dedicated non-admin Windows host from the production dashboard and test a free session from a phone on mobile data: video, audible audio, touch/gamepad controls, reconnect, and end.
6. Open the free campus pilot only after the real phone test. Keep commercial titles and payments off until rights, isolation, and provider onboarding are complete.

Render Free sleeps after inactivity and is documented for testing, not dependable production. Supabase Free can pause for low activity. These limits matter to a campus pilot.

## Paid service gate

Before charging players or paying hosts, obtain Razorpay business/UPI acceptance and Route approval, complete host linked accounts and KYC, verify capture/webhooks/refunds/payouts and reconciliation, and clear commercial game streaming rights. A personal UPI address is not a marketplace settlement system. Unknown third-party EXEs also need a verified Windows isolation boundary before public renting.

## Current evidence

The local site/API/host flow and free original game work on this PC. The actual Resident Evil Requiem process streamed 720p video and audio to a browser, and touch D-pad/A input moved through its menu, but the installed game later crashed twice with `0xc000001d`. It remains owner-private, and sustained phone gameplay is unverified. See [launch status](LAUNCH_STATUS.md).
