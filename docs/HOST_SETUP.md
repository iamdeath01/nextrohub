# P2Playr Host setup

This guide describes the current Host app workflow from the source. It is not evidence that a release build, a physical phone, or a particular store game has passed an end-to-end test.

## Before you start

- A Windows 11 gaming PC with an NVIDIA GPU and current driver that supports NVENC.
- FFmpeg with the Windows `gfxcapture` filter, `h264_nvenc`, and `libopus`. The Host app can request a per-user install from WinGet; the Host download does not include FFmpeg. If setup reports a missing component, install a compatible Windows build and run **Check PC setup** again.
- An internet connection to P2Playr and its WebRTC connection services.
- For a public host PC, an operator-managed dedicated standard Windows account. A game process runs with that account's file and network access; process cleanup is not a Windows security sandbox. The app does not verify that the Windows account is dedicated.
- ViGEmBus is optional for virtual Xbox controller input. Keyboard and mouse input can work without it.
- List only games that can be played without mandatory online game servers. Steam or EA may still require an initial account sign-in or license check; optional online features are outside this offline game workflow.

While hosting is enabled, Host asks Windows to keep the PC running through idle sleep timeouts. The request ends when hosting stops. Keep a laptop plugged in: Windows battery policies, closing the lid, and deliberately choosing Sleep can still suspend the PC. Host does not change the system's power settings or force the display to stay on.

## Connect and add a game

1. **Create and open.** Sign in on the P2Playr website, choose **Add a gaming PC**, and give the PC a name. Download and open P2Playr Host on that PC.
2. **Connect the account.** In the website's host setup panel, choose **Open Host app and connect**. The link contains a single-use code that expires five minutes after issue; it does not contain the permanent host credential. If the link does not open the app, copy the one-time code and paste it into the Host app's **Pairing code** field, then choose **Connect this PC**. The app exchanges the code with the fixed P2Playr service and stores its credential encrypted for the current Windows account. If the code expires or has already been used, create a new one from the website.
3. **Choose and test an offline game.** In Host, choose **Refresh games** to scan locally detected Steam and Epic installations. Select a detected title and review its game executable; choose it with **Choose .exe…** when discovery cannot identify one unambiguously. Confirm **This game supports offline play**, then choose **Add game on this PC**. For a title outside those libraries, start with **Add custom game…**, choose its EXE, review the title and confirm offline play. New games start private and disabled. Choose **Test selected game**, resolve any launcher/setup issue, then enable hosting.

Steam/Epic discovery reads local installation information; it does not install a game, establish a license, approve public lending, or guarantee the correct playable executable. Steam App IDs do not map universally to the game executable. Epic may have a usable launcher shortcut, or it may need a local executable selected in **Advanced settings**. The selected path and launcher arguments stay on this PC. Compatibility must be checked title by title.

## Game launch and window limits

The Host app checks for a new game window, capture, audio, and NVENC when **Test selected game** runs. A store launcher can open successfully while the game itself remains unlaunched. Complete any required Steam/EA/Epic sign-in or first launch on the PC, then retry. A launcher or account screen is never treated as a successful game capture. Warframe and other mandatory online games are excluded.

## Running Host in the background

**Run Host in background** minimizes the Host setup app and keeps its supervised hosting process running. Reopening the app restores the same window. Closing the app stops hosting normally.

The active game still uses this Windows desktop and GPU. Remote keyboard/mouse input requests game focus once at launch. If the PC owner switches to another application, remote input is released and paused; it cannot repeatedly pull the game back into focus. Returning to the game resumes fresh input. Game video may keep rendering while another application covers it, but minimizing the game or its own pause-on-unfocus behavior can stop useful frames.

This convenience does not create an independent gaming desktop. Simultaneous unrestricted local work and remote game input requires a separately supported Windows session with its own graphics/input environment, or a separate gaming PC. A hidden Host window, virtual monitor, or posted keyboard messages alone cannot provide that isolation.

The stream automatically fits the game's actual client dimensions into the selected Phone or PC encoding profile while preserving its aspect ratio. For an unrecognized game, Host preserves its native display mode and window size: resizing a fullscreen game's Windows rectangle does not change its render resolution and can clip the game. Choose Windowed or Borderless in the game's own graphics settings if its fullscreen mode cannot be captured correctly, then run **Test selected game** again. A narrow local profile recognizes `re9.exe` and adjusts its known `config.ini` display fields to a display-compatible window size, saving a local backup and restoring values it still owns at session end. That profile does not generalize to other titles and cannot make every game capturable.

Steam and Epic store-launch methods are restricted to the owner's private sessions. That gate does not verify rights clearance or the Windows account setup. Public rental requires rights clearance for the game and an operator-managed dedicated standard Windows account. A personal game license alone does not grant commercial streaming rights. Custom executable selection does not bypass rights review or anti-cheat restrictions.

No physical-device acceptance or Epic sign-in-and-play-through validation is recorded here. Treat those paths as unverified until tested on the intended device, account, and game. Do not advertise a game as supported based only on discovery or a successful launcher start.
