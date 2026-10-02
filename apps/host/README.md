# P2Playr Host for Windows

The Host app lends processing time from a Windows gaming PC to a player in the browser. It launches only a game the owner selected, captures that game window and its process audio, and sends video, audio, and approved controls over WebRTC. The player's browser does not need a client install.

## Host PC requirements

- Windows 11, an NVIDIA GPU with a current driver, and a standard Windows account dedicated to hosting.
- FFmpeg available on `PATH`, at `P2PLAY_FFMPEG`, or as `ffmpeg.exe` beside the Host app. It must include the Windows `gfxcapture` filter, `h264_nvenc`, and `libopus`.
- An internet connection that can reach the P2Playr API and WebRTC ICE services.
- Optional ViGEmBus driver for virtual Xbox input. The player can use the keyboard and mouse fallback without it.

## First run

1. Download and start `P2PlayrHost.exe` on Windows 11. It opens the Windows Host app. There is no game or FFmpeg bundled in the download.
2. Choose **Connect account** to open the host dashboard, sign in, and create a short-lived pairing link. Open the link to connect this PC. The installer registers the link for your Windows account. If link opening is unavailable, choose **Enter pairing details…** in the app and paste the dashboard's one-time code, which expires after five minutes. The app stores the host credential encrypted with Windows DPAPI for this Windows account.
3. Choose **Refresh games** to scan installed Steam and Epic libraries. Discovery is local and read-only. Select a title, choose its actual game `.exe`, then choose **Add game on this PC**. Steam manifests identify the App ID but do not provide a universal playable executable. Epic uses a matching installed launcher shortcut when available. If an Epic shortcut is missing, open **Advanced settings…** and choose **Use Custom EXE**. Store launch details, executable paths, and arguments stay on this PC.
4. Imported games are private to this PC by default. The app does not publish them. Personal game licenses do not permit commercial sharing by themselves; public lending requires rights approval.
5. Choose **Test selected game**. The app checks FFmpeg and NVIDIA encoding before testing the actual game window and its process audio. If the required video component is missing, choose **Install video component** to request a per-user WinGet install, then the app resumes the test. This does not elevate privileges or change firewall settings. FFmpeg is GPL-3.0; the Host download does not bundle it. If the installed build lacks a required component, install a compatible Windows build manually or place `ffmpeg.exe` beside the Host EXE or on `PATH`.
6. Choose **Enable hosting** after the local test passes. Keep the PC awake and online. **STOP HOSTING** disables new sessions and ends an active session. Closing the app stops hosting before it exits.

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
