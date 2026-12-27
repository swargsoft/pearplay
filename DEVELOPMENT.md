# PearPlay — Development Guide

Technical documentation for building, testing, and understanding PearPlay.

Offline-first P2P music sync app. Upload audio on one device, play it in perfect sync across all peers — no internet, no servers.

Built on the [Holepunch/Pear](https://docs.pears.com) stack: Hyperblobs (audio storage), Hyperbee (metadata index), hypercore-blob-server (local HTTP streaming), BLE-Swarm + Hyperswarm (peer discovery).

---

## Technical Features

- **Serverless sync** — pure P2P over BLE and WiFi, no cloud
- **Sample-accurate playback** — Web Audio API scheduled via NTP-corrected wall clock
- **Huygens NTP** — probe-pair algorithm with purity filtering, min-RTT selection, 500ms RTT cap; syncs in ~4 samples
- **Dedicated NTP channel** — separate `pearplay/ntp` Protomux channel, no head-of-line blocking from replication traffic
- **BLE-safe transfer** — NTP probing paused during blob transfer to prevent RTT corruption; resumes only after joiner confirms download complete via `peer-ready` handshake
- **Sync heartbeat** — host broadcasts position every 2s; joiners apply ±4% playback rate nudge to correct drift without seeking
- **Download progress** — per-track progress bar and percentage shown during BLE transfer (~30 KB/s)
- **Library** — play all, shuffle (Fisher-Yates), prev/next cycling with animated now-playing indicator

---

## Requirements

- **Node.js** v20+ — [nodejs.org](https://nodejs.org)
- **npm** v10+
- **macOS** (tested; Linux should work, Windows untested)

---

## Clone & Install

```bash
git clone https://github.com/swargsoft/pearplay.git
cd pearplay
npm install
node node_modules/electron/install.js   # downloads Electron binary
xattr -cr node_modules/electron/dist/Electron.app   # macOS only
```

---

## Run

```bash
npm run dev:desktop
```

Or from inside the desktop package:

```bash
cd apps/desktop
npm run dev
```

The Electron window opens automatically. Terminal shows `[worker]` logs from the Bare background process.

---

## Usage

### Host (the device with the music)

1. Click **Create** — a random 64-hex topic key is generated
2. Click **Copy** and share the topic with peers (paste in chat, AirDrop a text file, etc.)
3. Click **Add Music**, pick an MP3, click **Upload** — wait for `✓ Added: filename.mp3`
4. Wait for peers to connect and finish downloading (you'll see the play button spinner while waiting for `peer-ready`)
5. Click **▶** to start synced playback for all peers

### Joiner (every other device)

1. Paste the topic key into the input field
2. Click **Join**
3. Wait — the library will populate automatically and the track will download (progress bar shown per track)
4. Once NTP syncs and the buffer is ready, `peer-ready` is sent to the host automatically
5. Playback starts when the host presses play — no action needed

### Controls

| Control | Action |
|---|---|
| ▶ / ⏸ | Play / pause (synced across all peers) |
| ⏮ / ⏭ | Previous / next track in queue |
| **▶** (Library) | Queue all tracks and play |
| **⇄** (Library) | Shuffle the queue |

The currently playing track shows animated bars in the library list on all peers.

---

## How Sync Works

```
Host                                    Joiner
 │                                         │
 │── NTP probe (pearplay/ntp channel) ────▶│
 │◀─ NTP response ─────────────────────────│
 │   (repeat, min-RTT pair selection)      │
 │                                         │
 │── blob (pearplay/v1 channel) ──────────▶│
 │   (NTP paused during transfer)          │
 │◀─ peer-ready (NTP synced + decoded) ────│
 │   (NTP resumes)                         │
 │                                         │
 │── schedulePlay(serverTimeToExecute) ───▶│
 │   delayMs = serverTimeToExecute         │
 │           - (Date.now() + ntpOffset)    │
 │                                         │
 │   AudioBufferSourceNode.start(          │
 │     audioTime, offsetSeconds)           │
 │   (both peers schedule same wall time)  │
 │                                         │
 │── sync heartbeat every 2s ─────────────▶│
 │   (joiner nudges playbackRate ±4%)      │
```

**NTP corruption prevention** — BLE blob transfer saturates the TX queue. Both probes in a pair get equally delayed, producing 40,000–97,000ms RTTs that pass purity checks and corrupt the offset. Fixed by:

- 500ms RTT hard cap (discards congested pairs)
- Pausing NTP entirely during transfer, resuming only after `peer-ready`

---

## Project Structure

```
pearplay/
├── pearplay.png                  # Brand logo source (used for icons & splash)
├── apps/
│   ├── desktop/
│   │   ├── assets/               # icon.png / icon.icns / icon.ico / logo.png
│   │   ├── electron/
│   │   │   ├── main.js           # Electron main process, splash screen, worker spawn
│   │   │   └── preload.js        # Context bridge (window.bridge)
│   │   ├── workers/
│   │   │   └── main.js           # Bare worker: IPC handlers, BlobServer, NTP pause/resume
│   │   ├── renderer/
│   │   │   ├── index.html        # Tailwind + Lucide UI, fixed bottom player bar
│   │   │   ├── splash.html       # Startup splash with PearPlay branding
│   │   │   ├── assets/logo.png   # Logo used in UI
│   │   │   └── app.js            # Web Audio API, NTP-to-audioCtx scheduling,
│   │   │                         # loadBuffer streaming, sync heartbeat, library
│   │   └── forge.config.js       # Electron Forge packaging & makers
│   └── mobile/                   # Mobile app (WIP)
├── packages/
│   └── core/
│       └── backend/
│           └── roomApi.js        # P2P core: Hyperblobs, Hyperbee, Protomux channels,
│                                 # NTP (Huygens probe-pair), schedulePlay/Pause/Sync
└── .github/workflows/
    └── build-desktop.yml         # Tag-triggered release builds (macOS/Windows/Linux)
```

---

## Logging

Packaged builds write logs to disk (dev mode also uses `$TMPDIR/pearplay-dev/logs/pearplay.log`):

- **macOS:** `~/Library/Application Support/PearPlay/logs/pearplay.log`
- **Windows / Linux:** `~/.config/PearPlay/logs/pearplay.log`

Captured: Electron main process (`[main]`), Bare worker stdout/stderr (`[worker]`), and renderer `console.error`/`warn`, uncaught errors and rejections (`[renderer:error]`). The log rotates to `pearplay.old.log` once it exceeds 5 MB.

On macOS, packaged builds declare `NSLocalNetworkUsageDescription` and `NSBluetoothAlwaysUsageDescription` in `Info.plist` via `forge.config.js` (`packagerConfig.extendInfo`), required for LAN/Hyperswarm and Bluetooth permissions.

## Branding

The source logo lives at `pearplay.png` (1254×1254, transparent background). Derived assets:

| Asset | Purpose |
|---|---|
| `apps/desktop/assets/icon.png` | Source copy / Linux icon |
| `apps/desktop/assets/icon.icns` | macOS app icon (packaged) |
| `apps/desktop/assets/icon.ico` | Windows app icon (packaged) |
| `apps/desktop/assets/logo.png` | 512px logo (Dock icon at runtime) |
| `apps/desktop/renderer/assets/logo.png` | 512px logo (splash + in-app header) |

When the logo changes, regenerate the derived files from `pearplay.png`:

```bash
cp pearplay.png apps/desktop/assets/icon.png
magick pearplay.png -resize 512x512 apps/desktop/assets/logo.png
cp apps/desktop/assets/logo.png apps/desktop/renderer/assets/logo.png
magick pearplay.png -define icon:auto-resize=256,128,64,48,32,16 apps/desktop/assets/icon.ico

rm -rf /tmp/PearPlay.iconset && mkdir -p /tmp/PearPlay.iconset
for s in 16 32 128 256 512; do
  sips -z $s $s pearplay.png --out /tmp/PearPlay.iconset/icon_${s}x${s}.png >/dev/null
  d=$((s*2))
  sips -z $d $d pearplay.png --out /tmp/PearPlay.iconset/icon_${s}x${s}@2x.png >/dev/null
done
iconutil -c icns /tmp/PearPlay.iconset -o apps/desktop/assets/icon.icns
```

---

## Run Core Tests

```bash
npm run test:core
```

Runs `packages/core/tests/smoke.js` via `bare` — tests Hyperblobs put/get, Hyperbee index, listAudioFiles. No Electron needed.

---

## Building & Releasing

Pushing a `v*` tag triggers [`.github/workflows/build-desktop.yml`](.github/workflows/build-desktop.yml):

```bash
git tag v0.1.7
git push origin v0.1.7
```

The workflow:

1. Syncs `package.json` versions from the tag (`npm version <tag> --workspaces`)
2. Builds macOS (Apple Silicon), Windows (x64), and Linux (x64) with Electron Forge
3. Names artifacts `pearplay.<platform>.<version>.<ext>`
4. Uploads them to a GitHub Release, with install/signing notes in the release body

See [`SIGNING.md`](SIGNING.md) for how to enable Apple/Windows code signing when certificates are available.

---

## Troubleshooting

**App stuck on "Starting…"**
- Check terminal for `[worker]` lines. If none appear the worker crashed — look for `[electron] worker exited with code`.
- Re-run the `xattr` command and restart.

**Play button spins forever on host**
- Host waits for at least one `peer-ready` before enabling play. Joiner sends `peer-ready` only after both NTP syncs (4+ samples) and the audio buffer is fully decoded.
- On BLE, buffer download takes ~2–3 minutes for a 5MB MP3 — this is a physical radio limit (~30 KB/s).

**Peers not connecting**
- Confirm both machines are on the same WiFi network for Hyperswarm discovery.
- BLE discovery requires Bluetooth enabled on both machines.
- Check the BLE/WiFi peer counts in the room status row (Bluetooth + WiFi icons with counts).

**Audio out of sync after joining mid-playback**
- The sync heartbeat corrects drift within ~2s using playback rate nudge (±4%). Seeking is intentionally avoided as it causes 5000ms RTT spikes in the audio thread.

**Port conflict on blob server**
- The blob server binds to a random available port (`anyPort: true`). Check terminal for `blob server listening on http://127.0.0.1:<port>`.
