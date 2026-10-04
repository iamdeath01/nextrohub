# P2Playr Host for Windows

The Host app lends processing time from a Windows gaming PC to a player in the browser. It launches only a game the owner selected, captures that game window and its process audio, and sends video, audio, and approved controls over WebRTC. The player's browser does not need a client install.

## Host PC requirements

- Windows 11, an NVIDIA GPU with a current driver, and a standard Windows account dedicated to hosting.
- FFmpeg available on `PATH`, at `P2PLAY_FFMPEG`, or as `ffmpeg.exe` beside the Host app. It must include the Windows `gfxcapture` filter, `h264_nvenc`, and `libopus`.
- An internet connection that can reach the P2Playr API and WebRTC ICE services.
- Optional ViGEmBus driver for virtual Xbox input. The player can use the keyboard and mouse fallback without it.

## First run

1. Download and start `P2PlayrHost.exe` on Windows 11. It opens the Windows Host app. There is no game or FFmpeg bundled in the download.
2. Choose **Sign in**. Approve this PC in your signed-in P2Playr browser account; Host connects automatically. **Connection help** provides the manual one-time-code fallback. The app remembers this PC and stores the host credential encrypted with Windows DPAPI for this Windows account.
3. Choose **Scan libraries** for installed Steam or Epic games, or **Browse .exe** for a custom game. Confirm offline play and choose **Add to library**. Discovery is local and read-only; game paths and launch arguments stay on this PC.
4. Imports are private and disabled by default. Select a saved offline game and choose **Test & share game**. Host tests that actual game window and process audio, enables the installation only after the test passes, and explicitly publishes it for community play. A failed test or failed publication displays the reason; importing alone never shares a game.
5. Choose **Start hosting**. Shared games appear in the public catalog only while this PC is online and available. Private games remain in the owner's library. Any account can book a ready shared game; playing on your own PC is free.
6. Keep the PC awake and idle. **Stop hosting** makes this PC unavailable and ends an active session. Closing the app stops hosting before it exits. Personal licenses do not automatically permit commercial sharing; share only games you have permission to stream.

## FFmpeg setup

The Host app checks FFmpeg and NVENC before a game test or hosting. Use **Install video component** for the app's per-user WinGet request, or install a Windows FFmpeg build manually. The app checks the installed build and reports if any required component is missing. Alternatively, place `ffmpeg.exe` beside the Host EXE. Do not assume a generic FFmpeg build includes the Windows Graphics Capture filter. A compatible host setup can also be checked with `P2PlayrHost.exe doctor`.

The download does not bundle FFmpeg. FFmpeg distributions have their own license and source/notice requirements; operators distributing their own build must meet those requirements.

## Resolution and game support

At launch, the Host agent tries to choose the largest supported 16:9 game window that fits the current display, up to 1920×1080. Resident Evil Requiem has a host-side tested display profile for the known installation. Other games receive best-effort window sizing; a game can ignore it, use exclusive fullscreen, or require changing its own graphics settings. There is no universal resolution fix, and automatic sizing cannot make every game compatible. The stream can be reduced to fit the selected phone or PC profile.

Steam and Epic launches use their normal signed-in client. Steam uses the installed `steam.exe` and the App ID from its installed manifest; Epic requires an installed shortcut whose URI matches the manifest identity. The Host waits for a stable window from the selected game executable, so the Steam or Epic launcher screen is not streamed. Some games still require a one-time sign-in, update, or Play action in their launcher before the game window appears. Store launches are available only for owner-private play on this PC; the Host does not send the signed-in Windows profile to a public/catalog session. Discovery helps locate a local installation; it does not register, publish, or grant rights to a game. Anti-cheat and protected games may block capture or remote play. VALORANT is unsupported; the app does not start its protected game executable or bypass Vanguard. Personal game licenses do not automatically permit commercial rental.

## Host safety

Only one player can use a host at a time. The website and Host app provide stop controls. The game process job and temporary session profile clean up games, but they are **not** a Windows security sandbox: an EXE runs with the host account's filesystem and network access. Use a standard, dedicated Windows account with no personal files or signed-in personal apps, and only share games you trust and have permission to stream.

Pairing credentials are encrypted for the Windows account that paired this PC. Pair again if the Windows account changes. One-time pairing codes are exchanged directly with `https://p2playr.com`; neither a persistent credential nor the code is written to the Host log. Host diagnostics are written to the per-user P2Playr Host configuration folder as `host.log`.

## Command-line mode

The same executable supports `connect`, `add-game`, `doctor`, `test-game`, `serve`, `off`, and `list` commands for development and support. Starting it without arguments opens the Windows app. The installer registers one-time `p2playr://pair?code=...` links for the current Windows account; the link contains no persistent host credential.

Build locally with `cargo build --release --manifest-path apps/host/Cargo.toml`. Create matched, versioned direct EXE, ZIP, and per-user installer downloads with their SHA-256 manifest using `powershell -ExecutionPolicy Bypass -File scripts/package-host.ps1`; packaging also requires Inno Setup 6. Installer and host binaries are unsigned, so Windows SmartScreen may show its unsigned-app prompt until a production code-signing certificate is used.
