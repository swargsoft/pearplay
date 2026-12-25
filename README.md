# PearPlay

Offline-first P2P music sync app. Upload audio on one machine, play it in sync across devices on the same local network — no internet required.

Built on the [Holepunch/Pear](https://docs.pears.com) stack: Hyperblobs (audio storage), Hyperbee (metadata index), hypercore-blob-server (local HTTP streaming), BLE-Swarm + Hyperswarm (peer discovery).

---

## Requirements

- **Node.js** v20+ — [nodejs.org](https://nodejs.org)
- **npm** v10+
- **macOS** (desktop app tested on macOS; Linux should work, Windows untested)

---

## Clone & Install

```bash
git clone <your-repo-url> pearplay
cd pearplay
npm install
```

> **macOS only — after every `npm install`**, remove the Electron quarantine flag or it will refuse to launch:
> ```bash
> xattr -cr apps/desktop/node_modules/electron/dist/Electron.app
> ```

---

## Run Desktop App

```bash
npm run dev:desktop
```

Or from inside the desktop package directly:

```bash
cd apps/desktop
npm run dev
```

The Electron window opens automatically. Terminal will show `[worker]` logs from the Bare background process.

---

## Using the App

1. **Create a room** — click "Create Room". A random topic key is generated and shown.
2. **Copy the topic** — share it with the second laptop.
3. **Join from the second laptop** — paste the topic key and click "Join Room".
4. **Upload audio** — click "Choose File", pick an MP3, then "Upload". Wait for `✓ Added: filename.mp3`.
5. **Play** — click ▶ next to a track in the library, or use the "Play" button for the queue.

Both machines need to be on the same local network for BLE/Hyperswarm peer discovery to work.

---

## Project Structure

```
pearplay/
├── packages/
│   └── core/               # Shared P2P logic (ESM)
│       ├── backend/
│       │   └── roomApi.js  # Hyperblobs + Hyperbee + swarm
│       └── tests/
│           └── smoke.js
└── apps/
    └── desktop/            # Electron app (CommonJS)
        ├── electron/
│       │   ├── main.js     # Electron main process + worker spawn
│       │   └── preload.js  # Context bridge
        ├── workers/
        │   └── main.js     # Bare worker (IPC + BlobServer)
        └── renderer/
            └── app.js      # UI
```

---

## Run Core Tests

```bash
npm run test:core
```

Runs `packages/core/tests/smoke.js` via `bare` — tests Hyperblobs put/get, Hyperbee index, and listAudioFiles. No Electron needed.

---

## Troubleshooting

**App launches but stays on "Initializing…" forever**
- Check terminal for `[worker]` lines. If none appear, the worker crashed — look for `[electron] worker exited with code`.
- Re-run the `xattr` command above and restart.

**"Storing…" never finishes**
- Check terminal for `[worker] addAudioFile` log. If `filePath` shows as `undefined`, you're on an older build — pull latest.

**No peers connecting**
- Confirm both machines are on the same Wi-Fi network.
- BLE discovery requires Bluetooth to be enabled on both machines.

**Port conflict on blob server**
- The blob server uses a random available port (`anyPort: true`). If `http://127.0.0.1:49833` fails, check the terminal for the actual port logged as `blob server listening on`.
