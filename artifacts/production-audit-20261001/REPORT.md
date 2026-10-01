# P2Playr release audit — 1 October 2026

## Scope and release identity

Audited the existing platform, repaired the current code, and tested the actual Resident Evil Requiem installation on this PC. No starter, emulator, or replacement game was used for game acceptance. This report distinguishes code checks, actual game checks, live deployment checks, and checks that require equipment or accounts not available in this workspace.

- Live baseline: `p2playr.com/version` reported `47febf4455bcb4a6f78d7f4ceff6dce08f42fcbd`; `/ready` was healthy. RE9 had zero online hosts.
- Controlled-pilot release; unrestricted public commercial readiness and universal game/browser support are not certified. See the observed release record and remaining acceptance gates below.

## Repairs verified in source

### Stream framing and controls

- Capture uses the exact game client window, DPI awareness, and FFmpeg `gfxcapture` with explicit `resize_mode=scale_aspect`. The filter's default crop behavior could cut off a mismatched client rectangle before the picture reached the browser.
- Full React testing exposed another capture-side issue: RE9's client was 1920×1080 but the old encoded canvas was 1152×720. The shared capture now explicitly sizes its canvas from the current verified client rectangle, preserving aspect ratio within even profile bounds. The rebuilt host logs 1920×1080 client / 1280×720 Phone capture; relay is 960×540. GPU downscaling precedes CPU download.
- Host window sizing accounts for borders and the monitor work area. RE9 receives a reversible, backed-up change to its recognized resolution/window-mode keys. Unknown games receive best-effort Windows client sizing, without invented command-line flags or edits to undocumented configuration.
- Phone and PC modes are separate. Fit preserves the whole frame; optional Fill crops without stretching. Video intrinsic size, rendered bounds, safe areas, and transport appear in Connection Details.
- The player is rendered directly in the document body, away from transformed ancestors. Grid items may shrink below intrinsic video size. Removed the obsolete full-screen portrait overlay.
- Controls follow the actual rendered picture. Black-margin presses are ignored. Absolute phone input maps to the game client; desktop pointer lock remains relative. Desktop button releases work after dragging beyond the picture.
- Replaceable pointer and gamepad states use bounded latest-state slots. Key/button edges remain ordered. Sequenced release barriers reject delayed input from before blur, cancellation, or disconnect.

### Media and backlog

- WebRTC uses correctly advertised H.264 Baseline profiles, game-only Opus audio, short keyframe intervals, and bounded input queues.
- Relay carries H.264 plus AAC-LC game audio. Browser/server parsers identify a video keyframe using the video track, rather than accepting an audio sync sample as a recovery point.
- Backlog is bounded by bytes and age; recovery uses complete valid fragments and seeks toward live playback. Slow clients retain a final disconnection limit.
- Safari ManagedMediaSource is supported with remote playback disabled; regular MediaSource remains the fallback. Actual physical-device playback is a separate acceptance gate.
- Billing starts only after the authenticated player reports decoded playback, rather than when the host opens a connection.
- A real live relay session ended at roughly seven minutes because the host awaited each upload in the capture/input loop with a one-second deadline. The repaired host has an independent, cancellation-owned writer with at most an init segment and the newest complete unsent keyframe fragment queued (480 KiB plus one bounded in-flight unit). Capture/input continue through congestion, only complete unsent fragments are replaced, and a five-second persistent stall remains a final failure limit. This is not a guarantee that a slow uplink can sustain streaming.

### Accounts, rentals, and coins

- Persistent HttpOnly sessions; temporary network errors do not erase the signed-in user. Account changes reject stale requests and clear account-specific state.
- Cookie-changing requests are serialized, and a failed newer request re-reads the actual cookie identity. Login and recovery share a database row lock so a concurrent old-password login cannot survive recovery.
- Hashed, one-time account recovery codes, explicit saving acknowledgment, password-confirmed code rotation, and atomic revocation/replacement on recovery. No email delivery claim.
- Internal coin wallet, ledger history, idempotent transfers, reserved coin spending, unused-time refunds, host earnings, and locked demand quotes.
- Database-enforced append-only ledger, exact transfer pairs, bounded integer values, nonnegative balances, and credits limited to reserved debits. No unlimited signup minting or coin-to-cash promise.
- Public listings require rights clearance; an owned installation alone does not create a public lending license. Private game import transmits title/type, retaining executable paths on the host PC.
- Different owners can privately import the same title. Legacy private/shared titles pending rights review remain playable by their owner and invisible to other accounts.
- Supabase browser roles cannot read or write application tables. API shutdown finalizes sessions, and logs omit raw provider/SQL exception details.

### Windows distribution and deployment

- Native pairing/setup window; Steam and Epic discovery, executable selection, real-game capture test, explicit hosting on/off, and local logs.
- Optional user-requested FFmpeg installation from WinGet, followed by prerequisite checks. No bundled game or FFmpeg binary. Windows 11 and supported NVIDIA encoding are required by this version.
- Per-user installer, stable upgrade identity, uninstaller, portable ZIP/EXE, versioned files, and SHA-256 release manifest. The executable is unsigned.
- Deployment builds checked-in source instead of unpacking obsolete archives. Stable download URLs are retained in the build.
- Removed production dependency advisories by updating `@fastify/static` to 10.1.5 and pinning PostCSS to 8.5.28.

## Recorded checks

| Check | Result and practical limit |
|---|---|
| Actual RE9, WebRTC loopback | 1280×720; approximately 289 seconds; 17,355 decoded frames; zero reported drops; mouse/key input opened the actual Options menu |
| Actual RE9, relay loopback | 960×540; 179.638 seconds; 10,213 decoded frames; 13 drops; final queue 0 bytes, skipped segments 0, buffered ahead approximately 33 ms |
| Relay audio format | Recording verified as H.264 Constrained Baseline + AAC-LC, 48 kHz stereo; no claim of physical-phone audio audibility |
| Framing checks | Actual RE9 QA page viewed at 1280×588, 852×393, and 393×852; Fit retained the whole frame; black-bar presses did not send a press |
| Host tests | 33 passed in root and release, including capture aspect ratios, bounded relay recovery, stale input and release barriers |
| Web tests | 28 passed after terminal-message repair; typecheck and production static export passed |
| API/database | Dedicated fail-closed localhost PostgreSQL: 29/29 passed, zero skipped. Separate read-only Supabase RLS/privilege/balance checks passed |
| API standalone checks | Build passed, 25 passed; 3 database suites intentionally skipped in standalone mode |
| Production dependency audit | Zero known vulnerabilities against the primary npm registry after lock refresh |
| Full deployed React RE9 baseline | ~14 minutes direct WebRTC; F/menu input verified; player end settled cleanly |
| New capture, pre-upload-repair RE9 | 1280×720 direct, then 960×540 relay; framing and F/menu input verified; upload stalled ~7 minutes. Not a clean soak pass |
| VALORANT | Normal Riot Play reached the actual PC menu. No remote video/control acceptance, Vanguard bypass or supported-game claim |

Loopback game QA used production capture/encoder/input code and the player CSS. Loopback alone does not prove the complete live React rental path, iPhone Safari, Android hardware decoding, WAN latency, NAT/TURN traversal, or long-session reliability. The separate full deployed React test is recorded below. RTT is not input-to-visible or glass-to-glass latency. GPU-only capture was investigated on this hybrid-GPU laptop and not shipped because the tested NVENC device path did not work.

Evidence: `re9-browser-input.png`, `re9-webrtc-loopback.log`, `re9-relay-audio-bounded.log`, `valorant-normal-launch.log` in this directory. The game-generated files and account credentials remain local and outside the release source.

### Database test isolation correction

The earlier isolated-Supabase claim was withdrawn: its pooler ignored startup search-path options and the final run used `public`. Exact verified test fixtures were quarantined: authentication revoked, host tokens disabled, installations disabled, listings private; immutable coin ledger retained. No broad delete, truncate, restore or cascading cleanup was performed. See [the correction report](api-integration-isolation-correction.md). Tests now fail closed unless explicitly enabled against a dedicated named localhost `p2play_test_*` database, verify the actual database/schema before writes, reject production mode, and cover IPv6 loopback. The local 29/29 result supersedes the false isolation claim.

## External acceptance gates

1. Physical iPhone Safari and Android browser: real-game play, rotation, fullscreen, audio, editable controls, cancellation, long sessions, Wi-Fi/mobile data, and measured touch-to-visible response.
2. Owned dedicated TURN and cross-network direct/relay load tests. Free Render hosting sleeps when idle and has limited capacity; loopback results do not establish a campus-wide service level.
3. Rights-cleared public titles and host isolation. Public catalog is empty; RE9 remains the owner's private test title. The process job is not a security sandbox. A dedicated non-admin account without personal files is a mitigation, not complete isolation. Protected games may refuse capture/input; Steam/Epic discovery is not universal game compatibility, and VALORANT remains unsupported for remote play.
4. Trusted Windows signing and a clean-machine installer/prerequisite test before claiming frictionless distribution. Local installer verification is recorded separately below.
5. Cash checkout/payouts remain disabled until a real gateway/business setup is supplied and its charge/refund/payout paths are verified. Coins are internal units with no cash conversion or withdrawal. Promotional supply is operator-audited.

## Final release record

Current host package `v0.1.0-80a90c2defe9bfbf` is built from source `3c8a14fca79e9dac75ce26fff09ca724da5203e6`. Installer upgrade returned exit 0, the installed EXE matches the manifest and the encrypted config was preserved. The final runtime web repair is `e5ca62ab15de0fbf326a5b748c7deccce713f8f5`; the following acceptance records distinguish its PC check from the preceding 15-minute Phone-mode soak. Final observed deployment identity is saved in `final-live-release-check.json`.

- Host source commit: `ac001dc530d9977ea01706a270331711638e172e`; release commit: `db65138bd6609d29cc92fc02d75c45cd19c854d8`. Both are published in the private repository; `main` was advanced without force-pushing.
- Package `v0.1.0-b998377a443907e8`: EXE SHA-256 `cffb349d8a908ef7eff149b97d09da18a6e183471d90bdd3760eb93ee47f0bb7`; installer SHA-256 `033811a7b46dacdb8ffbf78df22a681a1dce9ce840abccc4ca1cd6a960ec9c9b`. Manifest checks matched every artifact, both in the release worktree and original workspace.
- Final per-user installer upgrade, uninstall, and reinstall each returned exit 0. The installed executable matched the manifest. The encrypted local configuration remained byte-identical through uninstall/reinstall. Native GUI verified at 125% Windows DPI; no Starter entry or helper game appears. Installed CLI version/help/doctor returned exit 0. The actual PC supports keyboard/mouse but has no available virtual gamepad driver, which the app reports accurately.

Those earlier lifecycle checks used the preceding package. Current EXE SHA-256 is `1ca1fcc3346597548d18a046b80b53b5f197ee471228f45a6401eb1f5894eeb6`; installer SHA-256 `eeb21c30c96f34e4b687dca42d63cc319c198c55380110bcea7e97f407bf564f`; ZIP SHA-256 `027d7ce69e9cea524d45708794b3505ca8d4778fd23542f6c20ccf9ac5aaceaa`. The manifest is BOM-free and stable/versioned files match. The installer remains unsigned and needs Windows 11, NVIDIA NVENC and compatible FFmpeg.

Before production migration, a PostgreSQL custom-format public-schema backup was created and validated with `pg_restore --list` at `C:\Users\upgra\.p2play\backups\public-before-release-20261001.dump` (SHA-256 `F5B37FF2992E393FA747CD7F05B782ED0B70FD1B216ADEDACFB3A0015DED7421`). It contains private account data and is excluded from the release. Do not restore over newer coin activity without reconciliation.

## Live acceptance — audited release

- At 2026-10-01 14:55 UTC, `https://p2playr.com/version` reported `ec667f40013c79379485b5cd48b501d2b2122ee9`, protocol 1; `/ready` was healthy. The persistent browser account survived deployment and refresh.
- Public config reports internal coins enabled (scale 100), cash checkout disabled. Published EXE and installer were downloaded and verified against the exact source-built hashes, not just against each other. Evidence: `live-release-check.json`.
- Current per-user upgrade completed with exit 0, preserved the encrypted host config, and installed the matching executable. The native GUI's actual RE9 capture test passed, then hosting was enabled.
- Full live React Phone-mode session `eca46698-fb3d-49c4-b750-811e028b457c` used actual RE9. The direct route initially attempted connection then automatically switched to HTTPS relay. Remote F actions reached the Main Story/Continue path and loaded the real saved game; mapped Escape opened the actual pause menu. No native key press or replacement game was used to produce those game actions.
- At about six minutes, relay reported 960×540, 29 FPS in the loaded scene, 241 ms buffer ahead, zero queued bytes/age and zero skipped browser segments. No end-to-end delay claim is made from that sample. The new session remained live past the previous seven-minute interruption.
- Desktop Phone mode is not a physical phone test. Fullframe geometry and native game screenshots agree; IAB viewport-override screenshots can show an unrelated whole-page scaling artefact and must not be used as physical-device proof.
- The edited Y binding was changed from F to Arrow Down; it moved the actual pause-menu selection from Restart to Load Game. F was restored and Escape resumed gameplay. Evidence: `re9-live-final-pause.png`, `re9-live-final-gameplay.png`.
- At 854 seconds of relay media playback, the stream remained live: 960×540, 46 FPS, 337 ms ahead, zero queue bytes and zero oldest-queued age. See `re9-live-final-relay-report.json`. This is a same-PC browser through the public HTTPS service, not an external phone/WAN soak or a measured latency improvement.
- The session reached its 15-minute reservation limit and the host stopped cleanly. A read-only database query confirmed `settled`, `endReason=time_limit`, 907 server-recorded seconds (14:55:26Z–15:10:33Z), free personal play and zero outstanding coin reservation. The host replaced one complete unsent media fragment during the session and continued successfully; it did not report an upload fault. Evidence: `re9-final-settlement.json`.
- The ordinary time-limit ending exposed misleading browser copy. Both relay and WebRTC terminal handlers now map the actual reason, latch terminal state before teardown, release held input and prevent a later connection callback from overwriting the final message. Tests cover the reason mapping.
- PC-mode testing received actual RE9 at 1280×720 with no touch overlay. It exposed a keyboard-focus bug after pressing Capture mouse: the button retained focus and the keyboard handler correctly excluded that UI target. The final web repair makes the video focusable, focuses it for PC picture/mouse actions, and restores game Escape forwarding while preserving the browser's reserved unlock/exit behavior.
- After publishing `e5ca62a`, PC session `49e708a3-1b7e-4f97-831b-47a553bd1741` decoded actual RE9 at 1280×720. Capture mouse focused VIDEO; IAB rejected pointer lock and the UI accurately offered absolute mouse fallback. A browser F press opened Main Story/Continue; browser Escape returned to the main menu. The matching 1280×720 viewport showed the full frame with no touch overlay. Queue was zero; one sample reported 58 FPS and 428 ms buffered ahead. Evidence: `re9-live-pc-keyboard-F.png`, `re9-live-pc-keyboard-Escape.png`, `re9-live-pc-report.json`. The session was manually ended and hosting remains enabled.
- Persistent login survived the final web deployment/reload. Web and API build IDs matched `e5ca62a`, host ID matched `3c8a14f…-80a90c2defe9bfbf`, `/ready` succeeded, and the published manifest matched the source exactly. Coins remain enabled; cash checkout remains disabled.
- A subsequent read-only check confirmed PC session `49e708a3…` settled with `player_end`, and its enabled machine returned to available. The time display uses hours:minutes; it must not be read as minutes:seconds. No speculative timer/billing change was shipped.
- Direct-route diagnosis remains narrower than a latency claim: PC session `49e708a3…` stayed ICE Checking / peer Connecting until the browser's 12-second first-playback fallback; the host had started encoding but connectivity was not established. The Phone soak reached ICE Connected then Disconnected. Candidate logs include host and server-reflexive addresses; they do not prove dedicated TURN is operational. Startup candidate-pair/inbound-video stats and an external network test are required to distinguish blocked UDP, TURN configuration and route failure. Do not increase the fallback delay or remove its working relay just to conceal that condition.

## Rollback and operation

The Windows GUI is left running with hosting enabled; closing it or sleeping the laptop stops availability. RE9 remains own-account private play. A public rental launch needs rights-cleared listings and adequately isolated hosts; enabling a public listing does not provide isolation.

For a regression in the final web-only repair, stop new reservations, let active sessions finish, then use Render's previous audited `ec667f4` deployment or a normal Git revert of `e5ca62a`. This retains the repaired host capture/relay writer and existing database/coin state, but restores the previous PC-focus and terminal-message behavior. Verify `/version`, `/ready`, installed/download hashes, pairing and one actual RE9 session before reopening reservations. No database migration accompanies the final web repair; do not restore the earlier private backup over newer balances or sessions. The saved database backup's archive list was verified, but a full restore drill and external load/device acceptance are not claimed.
