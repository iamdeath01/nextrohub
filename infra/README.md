# Infrastructure

## Local development

`compose.yaml` can start PostgreSQL and coturn for local or self-hosted work. Copy `.env.example` to a private `.env` and replace its values. On the prepared Windows PC, `scripts/Start-LocalDemo.ps1` starts a portable PostgreSQL instance, loopback TURN, the API, Next.js, and a local Caddy proxy. It does not start a host or demo game. Pass `-StartHost` only when a host is paired and has an approved local game. `scripts/Stop-LocalDemo.ps1` stops recorded processes. The local relay listens only on loopback and cannot connect a phone on another network.

## Campus deployment

- Supabase hosts PostgreSQL. The production project is live and migrated. Use its Session pooler Postgres URL with `sslmode=require` and store it only in the Render environment. The API startup command applies the checked-in migrations before serving traffic.
- One Render Web Service builds and serves both the static P2Playr website and Fastify/WebSocket API from `render.yaml`. `WEB_ORIGIN=https://p2playr.com` and build-time `NEXT_PUBLIC_API_URL=/` keep login and signaling on the same HTTPS origin. The `nextrohub-preview.netlify.app` address is a legacy interface preview, not production.
- `p2playr.com` is the live production domain. GoDaddy points its apex to Render (`216.24.57.1`) and `www` to `nextrohub.onrender.com`; Render serves the site over HTTPS and redirects `www` to the apex. GoDaddy has permanent HTTPS forwards from `nextrohub.com` and `www.nextrohub.com` to `p2playr.com`; DNS for the old `www` address may take time to finish propagating. The GoDaddy nameserver, Domain Connect, and DMARC records are preserved.
- WebRTC media travels between the browser and Windows host. Provision a public TURN service with expiring credentials for networks where direct connectivity fails. `TURN_URLS` and `TURN_SHARED_SECRET` are blank until a relay is ready. The local relay is not a production TURN service.

Before inviting students, verify public HTTPS and WebSocket signalling, sign-up/sign-in, host pairing, RE9 or another rights-cleared game streamed from a PC to a phone on another network, audible game audio, touch/controller input, clean shutdown, and TURN fallback. Keep payments disabled until the gateway and host payouts pass live provider onboarding and test flows. See [launch status](LAUNCH_STATUS.md) for what has actually been verified.
