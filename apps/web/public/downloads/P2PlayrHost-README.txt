P2Playr Host for Windows (0.2.0)

This package contains the Windows desktop host app and command-line tools. It
does not include a game or FFmpeg. Use a dedicated standard Windows account
with no personal files or signed-in personal apps.

Requirements: Windows 11, a current NVIDIA driver and supported NVIDIA GPU,
and FFmpeg with the gfxcapture filter, h264_nvenc encoder, and libopus encoder.

1. Install and open P2Playr Host, then sign in at https://p2playr.com/host.
   Create or select this PC, then choose Open Host app and connect. The link
   opens the Host app with a single-use code
   that expires in five minutes. Permanent credentials stay encrypted for
   this Windows account. If the link cannot open, paste the short-lived code
   into Enter pairing details... in the app and choose Connect this PC.
2. Refresh installed games and select an offline Steam or Epic title. Choose its actual
   game executable when needed. Use Add custom game... for a custom .exe, then
   confirm This game supports offline play, then choose Add game on this PC. Test selected
   game verifies launch and capture before enabling that local installation.
   Store launchers may require their own sign-in, update or Play click locally.
   The Host captures the selected game, never the launcher's account screen.
3. Choose Enable hosting and play from the website in Phone or PC
   mode. Stop hosting ends active sessions and makes this PC unavailable.
   Host requests that Windows keep the PC running while hosting is enabled.
   Keep laptops plugged in; lid-close, manual sleep and battery policies still apply.
4. Run Host in background minimizes the setup app while hosting stays on.
   Reopening Host restores the same app. The game uses this Windows desktop.
   Switching to another app pauses remote keyboard/mouse input; returning to
   the game resumes it. An independent game desktop requires a separate
   supported Windows/graphics session or another PC.

If the app requests its video component, use Install video component. PC setup checks
the required capture, video and audio components. The optional virtual
controller is separate; keyboard/mouse touch mappings work without it.
The stream fits the actual game frame automatically. Unrecognized games keep
their native display mode and window size. If a game's fullscreen mode cannot
be captured, select Windowed or Borderless in that game and test it again.
Games stay private until the owner publishes them for community play on the
website. Other accounts then book with coins; playing your own PC is free.
Publishing approves use of your signed-in Windows/game profile while you are
idle. The current process management is not a Windows security sandbox.
Use a dedicated gaming account without personal files for community hosting.
Check the game's streaming permission before publishing it.
On another Windows account, pair again; credentials use Windows DPAPI.

RE9 has a backed-up, reversible display profile. Fit preserves the whole
game picture; optional Fill crops its edges. Touch bindings are editable.

The Host download does not bundle FFmpeg. The optional winget package is GPL-3.0.
Install a compatible FFmpeg build or put ffmpeg.exe next to P2PlayrHost-v0.2.0-e0f26ed362961f7e.exe. If the
app reports a missing filter, encoder, or NVIDIA device, use a Windows FFmpeg
build containing all three required components and check again. Host
logs are saved beside the per-user P2Playr Host configuration as host.log.

Protected or anti-cheat games, exclusive fullscreen, remote use, and publishers'
licensing may prevent use. VALORANT is not supported. The process job is not a
security sandbox; do not host untrusted games on an account with personal data.

Release source: 9b3020152aa85b4d156ed5b788338394301eca64-e0f26ed362961f7e
