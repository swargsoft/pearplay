# PearPlay — Offline-First P2P Music Sync

## What this replaces

The old `peerplay` used **Trystero** (WebRTC over NOSTR/BitTorrent trackers) and a
custom LAN WebRTC transport. Both need the internet or a local signalling step.
`PearPlay` replaces all of that with **ble-swarm** (Holepunch's BLE transport) +
**hyperswarm** as a WiFi/internet fallback — zero servers, works on a plane.

---

## Architecture — mirrors pear-notes (core → desktop → mobile)

```
pearplay-core/            ← Bare JS, runs inside worker / worklet
  backend/
    main.js               ← HRPC RPC server (handles all commands)
    api.js                ← frontend API (bounded timeouts, calls getRPC())
    roomApi.js            ← room lifecycle, peer sync, NTP, playback schedule
    transport.js          ← ble-swarm + hyperswarm dual transport
  store/
    slices/
      roomSlice.js        ← room state (peers, queue, playback)
      syncSlice.js        ← sync / NTP state
  rpc.js                  ← setRPC / getRPC
  index.js                ← public exports

pearplay-desktop/         ← Electron (hello-pear-electron shape)
  workers/main.js         ← import '@pearplay/core/backend/main.js'
  renderer/               ← React UI (reuses peerplay UI components)
  electron/               ← thin shell + IPC proxy

pearplay-mobile/          ← React Native / Expo (hello-pear-react-native shape)
  src/
    backend/main.mjs      ← import '@pearplay/core/backend/main.js'
    lib/backendWorklet.ts ← start/stop worklet, call backendApi.ready()
    app/                  ← Expo Router screens
```

### Process model

**Desktop** — 3 processes (Electron renderer → main → Bare worker)
```
Renderer (React) ←preload/IPC→ Electron main ←PearRuntime.run duplex→ Bare worker
```

**Mobile** — 2 runtimes (Hermes view → Bare worklet)
```
View (React Native / Hermes) ←PearRuntime.run duplex→ Bare worklet
```

Both sides talk the same HRPC protocol defined in `pearplay-core`.

---

## Transport layer

| Scenario | Transport |
|---|---|
| No internet (plane, venue) | `ble-swarm` — BLE peer discovery + Noise-encrypted L2CAP streams |
| WiFi / internet available | `hyperswarm` — DHT-based peer discovery + holepunching |
| Both available | Both run in parallel; first connection wins per peer |

**Topic = room key** — a 32-byte key derived from the room invite.
Same key → same room. Peers find each other automatically.

`ble-swarm` connections and `hyperswarm` connections both emit `NoiseSecretStream`,
so they plug straight into `corestore.replicate()` — no special casing.

**Mobile lifecycle** — `bt.suspend()` / `bt.resume()` called from Bare's
`suspend` / `wakeup` events (same pattern as pear-notes-core/backend/main.js).

---

## Audio sync without a server

1. **Host election** — peer with the lowest public key is the scheduler.
2. **NTP peer-to-peer** — each peer runs the same NTP exchange directly with the
   host over the replicated autobase. EMA smoothing (α=0.2), min 10 samples.
3. **Scheduled actions** — host appends `{ action: 'play', serverTimeToExecute }`
   to autobase. All peers execute at that timestamp using `performance.now()` +
   clock offset.
4. **Audio files** — stored in `hyperdrive`, replicated over BLE/hyperswarm.
   No R2, no presigned URLs, no server bandwidth.

---

## Stack

| Package | Role |
|---|---|
| `ble-swarm` | BLE peer discovery + Noise streams (experimental, macOS 13+, iOS, Android) |
| `hyperswarm` | Internet/WiFi fallback transport |
| `corestore` | Persistent storage root, one layout per device |
| `hyperdrive` | Audio file storage + replication |
| `autobase` | Multi-writer CRDT for room state (queue, playback, NTP) |
| `hrpc` + `protomux` | Typed RPC between worker ↔ renderer |
| `hypercore-crypto` | Key pairs for BLE/swarm identity |
| `bare-bluetooth` | Underlying BLE platform binding (via ble-swarm) |
| `pear-mobile` | Mobile OTA + worklet launcher |
| `react-native-bare-kit` | Hosts the Bare worklet on iOS/Android |
| `@reduxjs/toolkit` | State management in core (shared with desktop + mobile) |

---

## Build order

### Phase 1 — `pearplay-core` (this is the foundation, build first)

- [ ] `rpc.js` — setRPC / getRPC
- [ ] `backend/transport.js` — ble-swarm + hyperswarm, dual start, lifecycle hooks
- [ ] `backend/roomApi.js` — room create/join, NTP sync, playback schedule, audio drive
- [ ] `backend/main.js` — HRPC command handlers
- [ ] `backend/api.js` — frontend API with bounded() timeouts
- [ ] `store/slices/roomSlice.js` — peers, queue, playback state
- [ ] `store/slices/syncSlice.js` — NTP offset, sync status
- [ ] `index.js` — exports

### Phase 2 — `pearplay-desktop`

- [ ] Electron shell (hello-pear-electron shape)
- [ ] `workers/main.js` → `import '@pearplay/core/backend/main.js'`
- [ ] `electron/main.js` — thin IPC proxy
- [ ] `renderer/` — React UI (room join, queue, playback controls, peer list)

### Phase 3 — `pearplay-mobile`

- [ ] Expo app (hello-pear-react-native shape)
- [ ] `src/backend/main.mjs` → `import '@pearplay/core/backend/main.js'`
- [ ] `src/lib/backendWorklet.ts` — start worklet, call backendApi.ready()
- [ ] `src/app/` — Expo Router screens (home, room, queue, settings)
- [ ] BLE permission handling (iOS: NSBluetoothAlwaysUsageDescription, Android: BLUETOOTH_SCAN/CONNECT/ADVERTISE)

---

## Key differences from peerplay

| peerplay | PearPlay |
|---|---|
| Trystero (NOSTR/torrent signalling) | ble-swarm (no signalling server) |
| LAN WebRTC (needs manual IP pairing) | hyperswarm (automatic DHT discovery) |
| Audio served from server/R2 | Audio in hyperdrive, replicated P2P |
| Next.js web app only | Electron desktop + React Native mobile |
| Needs internet for room creation | Works fully offline over BLE |
| WebSocket NTP | P2P NTP over autobase |

---

## BLE notes

- Supported: macOS 13+, iOS, Android. Linux: loads but untested. Windows: unsupported.
- `ble-swarm` is marked **experimental** by Holepunch — API may change.
- Both devices must use the same `pipe` option (`l2cap` default — faster).
- Call `bt.suspend()` when app backgrounds, `bt.resume()` when foregrounded.
- `bt.setOnline(true)` when WiFi/internet is up → BLE scans less aggressively
  (5s per 60s instead of continuous) since hyperswarm handles it.
