P2Playr Host for Windows (0.2.0)

This package contains the Windows desktop host app and command-line tools. It
does not include a game or FFmpeg. Use a dedicated standard Windows account
with no personal files or signed-in personal apps.

Requirements: Windows 11, a current NVIDIA driver and supported NVIDIA GPU,
and FFmpeg with the gfxcapture filter, h264_nvenc encoder, and libopus encoder.

1. Install and open P2Playr Host, then click Sign in in the app.
   Your browser opens P2Playr. Sign in or create an account, then click
   Connect this PC. The app connects automatically and remembers your PC.
   Permanent credentials stay encrypted for this Windows account. Connection
   help provides a manual fallback when browser connection is unavailable.
2. Choose Scan libraries for an offline Steam or Epic title, or Browse .exe
   for a custom game. Confirm This game supports offline play and choose
   Add to library. Select the saved game and click Test & share game.
   Only after a successful capture test does Host enable and publish it.
   Store launchers may require their own sign-in, update or Play click locally.
   The Host captures the selected game, never the launcher's account screen.
3. Choose Start hosting and play from the website in Phone or PC
   mode. Stop hosting ends active sessions and makes this PC unavailable.
   Host requests that Windows keep the PC running while hosting is enabled.
   Keep laptops plugged in; lid-close, manual sleep and battery policies still apply.
4. Minimize to background minimizes the setup app while hosting stays on.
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
Imported games stay private until you explicitly click Test & share game
and the capture test and publication succeed. The public catalog shows only
shared games with an online, available host; stopped or busy PCs are excluded. Shared play costs 5 coins per session; the host receives the full 5
coins once playback is confirmed and the session settles. New accounts start
with 100 coins. Playing from your own PC is free.
Publishing approves use of your signed-in Windows/game profile while you are
idle. The current process management is not a Windows security sandbox.
Use a dedicated gaming account without personal files for community hosting.
Check the game's streaming permission before publishing it.
On another Windows account, sign in again; credentials use Windows DPAPI.

RE9 and PRAGMATA have backed-up, reversible windowed display profiles. Capture
and encoding stay on the NVIDIA GPU. Fit preserves the whole game picture;
optional Fill crops its edges. Phone mode uses screen swipes for relative mouse
looking. Use the Look/Cursor toggle for aiming versus tapping game menus. Look
speed is adjustable from 1 to 2000, and the right look stick is optional.
Picture quality follows your connection in Auto mode. Standard caps data use;
Sharper probes more detail when the connection is healthy. Direct WebRTC adjusts
bitrate without changing the game frame size. A rate change briefly restarts
the video encoder at a keyframe; audio and input stay connected.

In Touch settings, Custom buttons adds labeled keyboard or left/right/middle
mouse actions. A new button opens placement mode immediately: drag it and press
Done, or use its saved position sliders. Each game remembers its own layout.
Every gameplay button can be moved and resized independently. Hold Fire and
slide the same finger to turn while shooting. Aim can be held or toggled; normal
look speed, aiming speed, vertical speed, movement dead zone and sprint are
adjustable. Camera mode never turns a stationary screen tap into a shot.
Updated direct WebRTC sessions send cumulative camera motion independently of
reliable key/button edges, with a reliable final motion total for loss recovery.
The game still uses the active Windows desktop. Independent local work while
someone plays needs a separate gaming computer or a supported isolated gaming
session with its own graphics and input; hiding the Host app does not create it.

The Host download does not bundle FFmpeg. The optional winget package is GPL-3.0.
Install a compatible FFmpeg build or put ffmpeg.exe next to P2PlayrHost-v0.2.0-e13a9b77f8f65889.exe. If the
app reports a missing filter, encoder, or NVIDIA device, use a Windows FFmpeg
build containing all three required components and check again. Host
logs are saved beside the per-user P2Playr Host configuration as host.log.

Protected or anti-cheat games, exclusive fullscreen, remote use, and publishers'
licensing may prevent use. VALORANT is not supported. The process job is not a
security sandbox; do not host untrusted games on an account with personal data.

Release source: c00099ecacfc0d12fdee77250d6205b24f1cad89-e13a9b77f8f65889
