P2Playr Host for Windows (0.1.0)

This package contains the Windows desktop host app and command-line tools. It
does not include a game or FFmpeg. Use a dedicated standard Windows account
with no personal files or signed-in personal apps.

Requirements: Windows 11, a current NVIDIA driver and supported NVIDIA GPU,
and FFmpeg with the gfxcapture filter, h264_nvenc encoder, and libopus encoder.

1. Start P2PlayrHost-v0.1.0-b998377a443907e8.exe. Sign in at p2playr.com, create a host machine, then copy
   its machine ID and one-time token into the app. The token is encrypted for
   this Windows account and cleared from the screen after pairing.
2. Scan Steam and Epic to find installed titles, select the game, and choose its
   actual .exe. Discovery is local and read-only. Leave Catalog ID blank to add
   a private installation on this PC, or enter an approved catalog game ID.
   Public lending requires the right to share that game.
3. Choose Check PC setup for FFmpeg (gfxcapture, h264_nvenc, libopus). If it is
   missing, click Install FFmpeg for a user-requested, per-user winget install;
   the app checks the installed components before you continue.
4. Test the selected game. A successful local capture test enables it for this PC.
5. Choose Enable hosting. Keep the PC awake and
   connected. STOP HOSTING ends active sessions and makes the PC unavailable.
6. On a different Windows account, pair again; credentials use Windows DPAPI.

The Host download does not bundle FFmpeg. The optional winget package is GPL-3.0.
Install a compatible FFmpeg build or put ffmpeg.exe next to P2PlayrHost-v0.1.0-b998377a443907e8.exe. If the
app reports a missing filter, encoder, or NVIDIA device, use a Windows FFmpeg
build containing all three required components and check again. Host
logs are saved beside the per-user P2Playr Host configuration as host.log.

The app best-effort sizes supported game windows to fit the host display. Some
titles override this setting or require an in-game resolution change. Protected
or anti-cheat games, exclusive fullscreen, remote use, and publishers' licensing
may prevent use. VALORANT is not supported. The process job is not a security
sandbox; do not host untrusted games on an account with personal data.

Release source: ac001dc530d9977ea01706a270331711638e172e-b998377a443907e8
