# P2Playr Host for Windows

The Host app lends processing time from a Windows gaming PC to a player in the browser. It launches only a game the owner selected, captures that game window and its process audio, and sends video, audio, and approved controls over WebRTC. The player's browser does not need a client install.

## Host PC requirements

- Windows 11, an NVIDIA GPU with a current driver, and a standard Windows account dedicated to hosting.
- FFmpeg available on `PATH`, at `P2PLAY_FFMPEG`, or as `ffmpeg.exe` beside the Host app. It must include the Windows `gfxcapture` filter, `h264_nvenc`, and `libopus`.
- An internet connection that can reach the P2Playr API and WebRTC ICE services.
- Optional ViGEmBus driver for virtual Xbox input. The player can use the keyboard and mouse fallback without it.

## First run

1. Download and start `P2PlayrHost.exe` on Windows 11. It opens the Windows Host app. There is no game or FFmpeg bundled in the download.
2. On the website, sign in and create a host machine. Copy its machine ID and one-time token into the app, then pair this PC. The app stores the token encrypted with Windows DPAPI for the current Windows account.
3. Choose **Scan Steam + Epic** to inspect standard installed-game locations. Discovery is local and read-only. Select a title and choose its actual game `.exe`; Steam does not provide a universal mapping to the playable executable, and some Epic launchers may hand off to another process. Optional launch arguments are entered one per line. For a launcher that starts the game in a separate process, enter the exact game process image name, such as `VALORANT-Win64-Shipping.exe`; this does not bypass anti-cheat.
4. Enter the title. Leave **Catalog ID** blank to save a private installation for this PC, or enter an approved catalog ID for a catalog game. The local EXE path stays on this PC. Personal game licenses do not permit commercial sharing by themselves; public lending requires rights approval.
5. Choose **Check PC setup** to verify FFmpeg, NVIDIA encoding, audio, and input prerequisites. If FFmpeg is missing, click **Install FFmpeg** to request a per-user install from the official WinGet source, then let the app check the installed build. This does not elevate or change firewall settings. FFmpeg is GPL-3.0; the Host download does not bundle it. If the installed build is missing a required component, install a compatible Windows build manually or put `ffmpeg.exe` beside the Host EXE or on `PATH`, then check again.
6. Select the saved game and run **Test selected game**. This launches it briefly and checks real game-window capture, NVIDIA H.264, and process audio. A successful test enables that installation for this host; public listing remains subject to rights review.
7. Choose **Enable hosting** and keep the PC awake and online. **STOP HOSTING** disables new sessions and ends an active session. Closing the app stops hosting before it exits.

## FFmpeg setup

The Host app checks the FFmpeg path and NVENC support before hosting. Use **Install FFmpeg** for the app's per-user WinGet request, or install a Windows FFmpeg build manually. The app checks the installed build and reports if any required component is missing. Alternatively, place `ffmpeg.exe` beside the Host EXE. Do not assume a generic FFmpeg build includes the Windows Graphics Capture filter. A compatible host setup can also be checked with `P2PlayrHost.exe doctor`.

The download does not bundle FFmpeg. FFmpeg distributions have their own license and source/notice requirements; operators distributing their own build must meet those requirements.

## Resolution and game support

At launch, the Host agent tries to choose the largest supported 16:9 game window that fits the current display, up to 1920×1080. Resident Evil Requiem has a host-side tested display profile for the known installation. Other games receive best-effort window sizing; a game can ignore it, use exclusive fullscreen, or require changing its own graphics settings. There is no universal resolution fix, and automatic sizing cannot make every game compatible. The stream can be reduced to fit the selected phone or PC profile.

Steam/Epic discovery helps locate a local installation; it does not register, publish, or grant rights to a game. The host still chooses the actual executable and an approved catalog entry. Anti-cheat and protected games may block capture or remote play. VALORANT is unsupported; the app does not start its protected game executable or bypass Vanguard. Personal game licenses do not automatically permit commercial rental.

## Host safety

Only one player can use a host at a time. The website and Host app provide stop controls. The game process job and temporary session profile clean up games, but they are **not** a Windows security sandbox: an EXE runs with the host account's filesystem and network access. Use a standard, dedicated Windows account with no personal files or signed-in personal apps, and only share games you trust and have permission to stream.

Pairing credentials are encrypted for the Windows account that paired this PC. Pair again if the Windows account changes. Host diagnostics are written to the per-user P2Playr Host configuration folder as `host.log`.

## Command-line mode

The same executable supports `connect`, `add-game`, `doctor`, `test-game`, `serve`, `off`, and `list` commands for development and support. Starting it without arguments opens the Windows app. Prefer the app for pairing so the one-time token is not passed in a command-line argument.

Build locally with `cargo build --release --manifest-path apps/host/Cargo.toml`. Create matched, versioned direct EXE, ZIP, and per-user installer downloads with their SHA-256 manifest using `powershell -ExecutionPolicy Bypass -File scripts/package-host.ps1`; packaging also requires Inno Setup 6. Installer and host binaries are unsigned, so Windows SmartScreen may show its unsigned-app prompt until a production code-signing certificate is used.
