# Local WebRTC relay

This small Rust TURN server binds **only** to `127.0.0.1`. It makes a browser and Windows host on the same computer connect reliably during development. It is not reachable by students on other devices and is not the production TURN service. The relay disables the Windows UDP connection-reset behavior that otherwise stops the server's read loop after an unreachable peer sends an ICMP error.

From the repository root, run these commands in separate PowerShell terminals after PostgreSQL is ready:

```powershell
$env:P2PLAY_LOCAL_TURN_PASSWORD = 'choose-a-local-test-password'
cargo run --manifest-path infra/local-turn/Cargo.toml
```

```powershell
$env:WEB_ORIGIN = 'http://127.0.0.1:8080'
$env:TURN_URLS = 'turn:127.0.0.1:3478?transport=udp'
$env:TURN_TEST_USERNAME = 'demo'
$env:TURN_TEST_CREDENTIAL = 'choose-a-local-test-password'
$env:FORCE_RELAY_ICE = 'true'
pnpm dev:api
```

Start the web app, local Caddy proxy, and paired Windows host in their own terminals. Open `http://127.0.0.1:8080` and select an explicitly configured real game. `TURN_TEST_USERNAME`, `TURN_TEST_CREDENTIAL`, and `FORCE_RELAY_ICE` are ignored when `NODE_ENV=production`.

For students on other networks, deploy the coturn service from `infra/compose.yaml` to a publicly reachable server and set `TURN_URLS` plus `TURN_SHARED_SECRET` in the production API. Do not publish this loopback relay or the local test credentials.
