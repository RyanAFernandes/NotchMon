# NotchMon

<div align="center">

![Linux Mint](https://img.shields.io/badge/Linux_Mint-87CF3E?style=flat-square&logo=linuxmint&logoColor=white)
![Cinnamon](https://img.shields.io/badge/Cinnamon-4A86CF?style=flat-square)
![AI Assisted](https://img.shields.io/badge/AI-Assisted-8A2BE2?style=flat-square&logo=openai&logoColor=white)

</div>

NotchMon is a Cinnamon extension that puts Calendar, System, Media, Timer, and
System Monitor modes inside one compact bubble at the top of the screen. Its
optional Clipboard and Record bubbles are experimental and disabled by default.

> [!WARNING]
> **NotchMon is currently in early beta and is NOT recommended for daily use.**
>
> The current version has known critical rendering issues that may cause visual corruption, UI instability, and Cinnamon extension crashes.
>
> Some features may behave unexpectedly or fail entirely. Use it only for testing and development in a non-critical environment.
>
> **This project is under active development. Stability is not guaranteed.**

## Features

- **Calendar:** embeds Cinnamon's calendar and its event list. The agenda is
  built when the calendar panel starts and then follows date and event signals.
- **System:** controls audio, brightness, battery, Wi-Fi, Bluetooth, Night
  Light, power profiles, session actions, and notification history.
- **Media:** shows MPRIS playback details, artwork, lyrics, transport controls,
  and a continuously animated snake-style progress bar.
- **Timer:** includes a countdown and Pomodoro cycle.
- **System Monitor:** shows selected CPU, logical processor, GPU, RAM, SSD, and
  network data. Hardware sources are read only while Monitor is active.
- **Clipboard · Experimental:** keeps a small, in-memory history of copied text
  and images while that bubble is active.
- **Record · Experimental:** records one selected X11 screen with FFmpeg.

## Controls and settings

- **Alt + Left/Right:** move between enabled modes.
- **Alt by itself:** expand or collapse the bubble by default.
- **Hover:** expand the bubble; click its top area to pin or unpin it.

The extension preferences have three pages: **Behavior**, **Visuals**, and
**Experimental**. Behavior controls fullscreen visibility, enabled modes,
shortcuts, Monitor components and refresh interval, Timer durations, and the
large CPU graph. Visuals controls notch corner radii and overall size.
Experimental contains Clipboard and Record modes and recording frame rate.

## Install

1. Copy or clone this repository into Cinnamon's extensions directory:

   ```sh
   mkdir -p ~/.local/share/cinnamon/extensions
   cp -r NotchMon ~/.local/share/cinnamon/extensions/notchmon@local
   ```

2. Enable **NotchMon** in **System Settings → Extensions**.
3. Open the extension preferences to configure it.

If Cinnamon does not discover the extension immediately, log out and back in.

## Requirements

- Cinnamon 6.6
- Linux desktop services used by enabled features, including Cinnamon's audio
  and calendar services, NetworkManager, and BlueZ where available
- FFmpeg and X11 for screen recording
- Python 3 and X11 for the global modifier-only Alt shortcut
- An MPRIS-compatible media player for media controls

Hardware metrics depend on what the kernel and device drivers expose. NVIDIA
metrics use `nvidia-smi` when available; other GPU data comes from Linux device
interfaces. Unsupported devices are omitted or shown as unavailable.

## Project structure

```text
NotchMon/
├── extension.js                 # Cinnamon lifecycle and settings coordinator
├── metadata.json                # Cinnamon extension metadata
├── settings-schema.json         # Behavior, Visuals, and Experimental preferences
├── stylesheet.css               # Actor styles
├── modules/
│   ├── helpers/
│   │   └── key-monitor.py       # X11-only modifier release monitor
│   ├── services/
│   │   ├── keybindings.js      # Cinnamon shortcuts and key capture
│   │   ├── mpris.js            # Media player and lyrics service
│   │   ├── notificationService.js
│   │   └── systemStatus.js     # Desktop controls and system services
│   └── ui/
│       ├── calendar.js         # Cinnamon calendar and agenda adapter
│       ├── manager.js          # Shared notch actor and mode routing
│       ├── notch.js            # Notch view and mode rendering
│       ├── sys_monitor.js      # Metric reader and graph panel
│       └── timer.js            # Timer and Pomodoro panel
├── experimental/
│   ├── clipboard.js             # Clipboard notch, loaded on demand
│   └── recording.js             # FFmpeg recording service
```

Cinnamon's `imports` system exposes each JavaScript module by its current file
name. Directory names are lowercase.
