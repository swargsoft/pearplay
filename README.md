<p align="center">
  <img src="pearplay.png" alt="PearPlay logo" width="160" />
</p>

<h1 align="center">PearPlay</h1>

<p align="center">
  <strong>Play music together — perfectly in sync, even without internet.</strong><br/>
  One device hosts the music. Every other device plays along in perfect time.
</p>

<p align="center">
  <a href="https://github.com/swargsoft/pearplay/releases/latest">Download</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="DEVELOPMENT.md">Developer docs</a> ·
  <a href="https://github.com/swargsoft/pearplay/issues">Report an issue</a>
</p>

---

## Download

**Current version: v0.1.10**

| Platform | Download |
|---|---|
| 🍎 **macOS** (Apple Silicon / M-series) | [pearplay.mac-arm64.0.1.10.dmg](https://github.com/swargsoft/pearplay/releases/download/v0.1.10/pearplay.mac-arm64.0.1.10.dmg) |
| 🪟 **Windows** (64-bit) | [pearplay.windows.0.1.10.exe](https://github.com/swargsoft/pearplay/releases/download/v0.1.10/pearplay.windows.0.1.10.exe) |
| 🐧 **Linux** (64-bit) | [pearplay.linux.0.1.10.zip](https://github.com/swargsoft/pearplay/releases/download/v0.1.10/pearplay.linux.0.1.10.zip) |

All releases are listed on the [Releases page](https://github.com/swargsoft/pearplay/releases).

### ⚠️ First launch notice (unsigned builds)

PearPlay is not yet code-signed by Apple or Microsoft, so your OS may show a warning the first time you open it.

**macOS** — if you see *"cannot be opened because the developer cannot be verified"* or *"PearPlay is damaged and can't be opened"*:

- First drag **PearPlay** from the DMG into your **Applications** folder.
- Right-click the app → **Open** → **Open anyway**
- Or, if it still says it's damaged, clear the download quarantine flag in Terminal:

  ```bash
  xattr -cr /Applications/PearPlay.app
  open /Applications/PearPlay.app
  ```

  If you're running it straight from Downloads first, run `xattr -cr ~/Downloads/PearPlay.app` instead.

**Windows** — if SmartScreen appears, click **More info** → **Run anyway**.

---

## What is PearPlay?

PearPlay lets a group of devices listen to the same music at the same moment — like hitting play on every phone and laptop at once. It works:

- 🏠 **Without internet** — on the same WiFi, or even a phone hotspot
- ✈️ **Across the internet** — over a direct peer-to-peer connection, no server or account
- 📶 **Over Bluetooth** — for nearby devices with no network at all

No sign-up, no cloud, no subscriptions. Your music stays on your devices.

---

## How it works

1. **Pick a connection mode** — Internet, LAN / Hotspot, or Bluetooth.
2. **Create a room** on the device that has the music.
3. **Share the room** — copy the room code, share the QR code, or scan to join.
4. **Add your songs** — pick one or more MP3 files.
5. **Press play** — every connected device starts the same song at the same instant and stays in sync.

| Control | What it does |
|---|---|
| ▶ / ⏸ | Play or pause on every connected device |
| ⏮ / ⏭ | Previous or next song |
| **▶** in Library | Play the whole library |
| **⇄** in Library | Shuffle your music |
| **Copy / QR** | Share the room with friends |

You can switch between dark and light mode with the button in the top-right corner.

---

## Features

- **In-sync playback** — everyone hears the same beat at the same time
- **Three ways to connect** — Internet, same WiFi/hotspot, or Bluetooth
- **Your music stays yours** — songs are sent directly between devices, never uploaded to a server
- **Download progress** — see each song arriving in real time
- **Library controls** — play all, shuffle, skip, and rewind
- **Light & dark themes**

---

## Tips & troubleshooting

**A song takes a while to arrive over Bluetooth** — Bluetooth is slow by nature (~30 KB/s). A 5 MB song can take a couple of minutes. WiFi or Internet is much faster.

**Can't find each other on WiFi?** — Make sure both devices are on the same network and that your firewall isn't blocking local connections.

**Play button keeps spinning on the host** — The host waits for at least one friend to finish downloading and syncing before starting playback. Give it a moment, especially over Bluetooth.

**Audio drifts slightly out of sync mid-song?** — PearPlay automatically corrects small drift within a couple of seconds. No action needed.

**Connecting over LAN or Internet isn't finding your other device (macOS)** — the first time you use LAN/Internet mode, allow **Local Network** access when macOS asks (or go to **System Settings → Privacy & Security → Local Network** and enable PearPlay). Also accept the firewall prompt if one appears, and make sure both devices are on the same WiFi for LAN mode.

**Need logs for an installed app?** Open the log file at:

- **macOS:** `~/Library/Application Support/PearPlay/logs/pearplay.log`
- **Windows / Linux:** `~/.config/PearPlay/logs/pearplay.log`

Logs include the main process, worker, and renderer output — useful when reporting an issue.

**App looks stuck on "Starting…"** — Quit and reopen the app. If it persists, please [open an issue](https://github.com/swargsoft/pearplay/issues) with your OS, the log file contents, and what you were doing.

---

## About

PearPlay is crafted with ❤️ by **SwargSoft**.

Want to build it yourself, contribute, or dig into the peer-to-peer internals? See [DEVELOPMENT.md](DEVELOPMENT.md).
