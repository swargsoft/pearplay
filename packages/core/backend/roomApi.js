import Corestore from 'corestore'
import Autobase from 'autobase'
import Hyperblobs from 'hyperblobs'
import Hyperbee from 'hyperbee'
import hyperCoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import Protomux from 'protomux'
import c from 'compact-encoding'
import { initTransport, start, suspend, resume, destroy as destroyTransport, setOnline, status } from './transport.js'

let store = null
let base = null
let blobs = null
let bee = null
let keyPair = null
let roomTopic = null
let _onUpdate = null

// open protomux channels for broadcasting play/pause/ntp
const channels = new Set()

// remote peers: beeKey hex -> { bee, blobCore }
const remotePeers = new Map()

// ─── NTP state ───────────────────────────────────────────────────────────────
const NTP_MAX          = 16    // measurements window
const NTP_INITIAL_MS   = 50    // fast burst interval
const NTP_STEADY_MS    = 2500  // steady state interval
const PROBE_GAP_MS     = 25    // gap between probe pair
const PROBE_GAP_TOL_MS = 15    // purity tolerance — loosened for BLE (was 5)

let ntpOffset  = 0
let ntpSynced  = false
let _ntpTimer  = null
let _probeCounter = 0
let _pendingFirst = null
const _measurements = []        // sliding window of pure pairs
let _bestMeasurement = null     // all-time lowest RTT — never evicted

// ─── Boot ────────────────────────────────────────────────────────────────────

export async function ready({ storage }) {
  store = new Corestore(storage)
  await store.ready()
  keyPair = hyperCoreCrypto.keyPair()

  const blobCore = store.get({ name: 'audio-blobs' })
  await blobCore.ready()
  blobs = new Hyperblobs(blobCore)

  const beeCore = store.get({ name: 'audio-index' })
  bee = new Hyperbee(beeCore, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await bee.ready()
}

// ─── Room ────────────────────────────────────────────────────────────────────

export async function joinRoom({ topic }) {
  roomTopic = Buffer.isBuffer(topic) ? topic : Buffer.from(topic, 'hex')

  base = new Autobase(store, null, {
    apply: applyOp,
    open: (s) => s.get({ name: 'room-state' })
  })
  await base.ready()

  initTransport({
    keyPair,
    topic: roomTopic,
    onConn: (conn) => {
      store.replicate(conn)
      conn.on('error', () => {})

      const mux = Protomux.from(conn)
      const ch = mux.createChannel({
        protocol: 'pearplay/v1',
        onopen () {
          const hello = JSON.stringify({
            coreKey: b4a.toString(blobs.core.key, 'hex'),
            beeKey: b4a.toString(bee.core.key, 'hex')
          })
          this.messages[0].send(b4a.from(hello))
          console.error('[roomApi] sent hello, beeKey:', b4a.toString(bee.core.key, 'hex').slice(0, 8))
          channels.add(this)
        },
        onclose () {
          channels.delete(this)
        },
        messages: [
          {
            // message[0]: hello / play / pause (data plane)
            encoding: c.raw,
            onmessage (raw, ch) {
              try {
                const msg = JSON.parse(b4a.toString(raw))
                if (msg.beeKey && msg.coreKey) {
                  console.error('[roomApi] received hello from peer, beeKey:', msg.beeKey.slice(0, 8))
                  _openRemotePeer(msg).then(() => {
                    if (_onUpdate) _onUpdate({ type: 'track-added' })
                  }).catch(e => console.error('[roomApi] openRemotePeer err:', e.message))
                } else if (msg.type === 'play' || msg.type === 'pause' || msg.type === 'sync') {
                  if (_onUpdate) _onUpdate(msg)
                }
              } catch {}
            }
          },
          {
            // message[1]: NTP only — dedicated channel, never blocked by data traffic
            encoding: c.raw,
            onmessage (raw, ch) {
              try {
                const msg = JSON.parse(b4a.toString(raw))
                if (msg.type === 'ntp-ping') {
                  const t1 = Date.now()
                  ch.messages[1].send(b4a.from(JSON.stringify({
                    type: 'ntp-pong', t0: msg.t0, t1, t2: Date.now(),
                    groupId: msg.groupId, idx: msg.idx
                  })))
                } else if (msg.type === 'ntp-pong') {
                  _handleNtpPong(msg)
                }
              } catch {}
            }
          }
        ]
      })
      if (ch) ch.open()
    }
  })

  await start()
}

function _broadcast(msg) {
  const data = b4a.from(JSON.stringify(msg))
  for (const ch of channels) {
    try { ch.messages[0].send(data) } catch {}
  }
}

function _broadcastNtp(msg) {
  const data = b4a.from(JSON.stringify(msg))
  for (const ch of channels) {
    try { ch.messages[1].send(data) } catch {}
  }
}

async function applyOp(batch) {
  for (const node of batch) {
    try {
      const op = JSON.parse(b4a.toString(node.value))
      if (_onUpdate) _onUpdate(op)
    } catch {}
  }
}

async function _openRemotePeer({ coreKey, beeKey }) {
  if (remotePeers.has(beeKey)) return
  const localBeeKey = b4a.toString(bee.core.key, 'hex')
  if (beeKey === localBeeKey) return

  const remoteBlob = store.get({ key: Buffer.from(coreKey, 'hex') })
  const remoteBeeCore = store.get({ key: Buffer.from(beeKey, 'hex') })
  await Promise.all([remoteBlob.ready(), remoteBeeCore.ready()])

  const remoteBee = new Hyperbee(remoteBeeCore, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await remoteBee.ready()
  remotePeers.set(beeKey, { bee: remoteBee, blobCore: remoteBlob })
  console.error('[roomApi] opened remote peer bee:', beeKey.slice(0, 8))

  remoteBeeCore.on('append', () => {
    if (_onUpdate) _onUpdate({ type: 'track-added' })
  })
}

// ─── Audio ───────────────────────────────────────────────────────────────────

export async function addAudioFile({ name, buf }) {
  const blobId = await blobs.put(buf)
  const coreKey = b4a.toString(blobs.core.key, 'hex')
  const entry = { name, blobId, coreKey, size: buf.length, addedAt: Date.now() }
  await bee.put('/audio/' + name, entry)
  return { name, blobId, coreKey }
}

export async function getAudioMeta({ name }) {
  const node = await bee.get('/audio/' + name)
  return node ? node.value : null
}

export async function listAudioFiles() {
  const seen = new Set()
  const entries = []

  const readBee = async (b) => {
    try { await b.update() } catch {}
    for await (const node of b.createReadStream({ gte: '/audio/', lt: '/audio/~' })) {
      if (!seen.has(node.value.name)) {
        seen.add(node.value.name)
        entries.push(node.value)
      }
    }
  }

  await readBee(bee)
  for (const { bee: remoteBee } of remotePeers.values()) {
    await readBee(remoteBee).catch(() => {})
  }

  return entries
}

// ─── Playback scheduling ─────────────────────────────────────────────────────

const SYNC_THRESHOLD_S = 0.10  // seek if drift > 100ms

export async function schedulePlay({ audioKey, serverTimeToExecute }) {
  _broadcast({ type: 'play', audioKey, serverTimeToExecute })
}

export async function schedulePause({ serverTimeToExecute }) {
  _broadcast({ type: 'pause', serverTimeToExecute })
}

export async function appendToQueue({ audioKey, name }) {}

// host calls this periodically with its current playback position
export function broadcastSync({ audioKey, position }) {
  if (channels.size === 0) return
  _broadcast({ type: 'sync', audioKey, position, serverTime: Date.now() })
}

// joiner calls this when it receives a sync message
// returns { rate } to adjust playback speed, or null if in sync
export function handleSync({ audioKey, position, serverTime, currentPosition }) {
  const transitSec = Math.max(0, (Date.now() + ntpOffset - serverTime)) / 1000
  const hostPosition = position + transitSec
  const drift = hostPosition - currentPosition  // positive = joiner behind, negative = joiner ahead

  console.error('[sync] drift:', (drift * 1000).toFixed(1) + 'ms')

  // dead zone — within 20ms, don't touch playback rate
  if (Math.abs(drift) < 0.020) return { rate: 1.0 }

  // nudge rate: behind → speed up, ahead → slow down
  // cap at ±4% to keep audio quality acceptable
  const nudge = Math.max(-0.04, Math.min(0.04, drift * 2))
  console.error('[sync] drift:', (drift * 1000).toFixed(1) + 'ms rate:', (1.0 + nudge).toFixed(3))
  return { rate: 1.0 + nudge }
}

// ─── NTP (beatsync coded probe pair / Huygens algorithm) ─────────────────────
//
// Two probes sent PROBE_GAP_MS apart. The server echoes t1/t2 for each.
// We validate that server inter-arrival gap ≈ client inter-departure gap
// (within PROBE_GAP_TOL_MS). Impure pairs (corrupted by queuing/GC) are
// discarded. From pure pairs we pick the lower-RTT measurement.
// Final offset = min-RTT measurement across the window (RFC 5905 §10).

export function startNtp() {
  if (_ntpTimer) return
  _scheduleNtp()
}

function _scheduleNtp() {
  const interval = _measurements.length < NTP_MAX ? NTP_INITIAL_MS : NTP_STEADY_MS
  _ntpTimer = setTimeout(() => {
    _sendProbePair()
    _scheduleNtp()
  }, interval)
}

function _sendProbePair() {
  if (channels.size === 0) return
  const groupId = _probeCounter++
  _broadcastNtp({ type: 'ntp-ping', t0: Date.now(), groupId, idx: 0 })
  setTimeout(() => {
    if (channels.size === 0) return
    _broadcastNtp({ type: 'ntp-ping', t0: Date.now(), groupId, idx: 1 })
  }, PROBE_GAP_MS)
}

function _handleNtpPong({ t0, t1, t2, groupId, idx }) {
  const t3 = Date.now()
  const rtt    = (t3 - t0) - (t2 - t1)
  const offset = ((t1 - t0) + (t2 - t3)) / 2
  const m = { t0, t1, t2, t3, rtt, offset, groupId }

  if (idx === 0) {
    _pendingFirst = m
    return
  }

  // idx === 1: validate purity
  const first = _pendingFirst
  _pendingFirst = null
  if (!first || first.groupId !== groupId) return

  const clientGap = m.t0 - first.t0
  const serverGap = m.t1 - first.t1
  const drift = Math.abs(serverGap - clientGap)

  if (drift > PROBE_GAP_TOL_MS) {
    console.error('[ntp] impure pair drift:', drift.toFixed(1) + 'ms — discarded')
    return
  }

  // pure pair — keep lower-RTT measurement
  const best = first.rtt <= m.rtt ? first : m
  if (_measurements.length >= NTP_MAX) _measurements.shift()
  _measurements.push(best)

  // update all-time best (never evicted — queuing only adds delay, never subtracts)
  if (!_bestMeasurement || best.rtt < _bestMeasurement.rtt) {
    _bestMeasurement = best
  }

  // min-RTT selection: best from current window, but never worse than all-time best
  let winBest = _bestMeasurement
  for (const s of _measurements) {
    if (s.rtt < winBest.rtt) winBest = s
  }
  ntpOffset = winBest.offset
  ntpSynced = _measurements.length >= NTP_MAX

  console.error('[ntp] pure pair rtt:', best.rtt.toFixed(1) + 'ms offset:', ntpOffset.toFixed(1) + 'ms samples:', _measurements.length + '/' + NTP_MAX)
}

export function getNtpState() {
  return { offset: ntpOffset, synced: ntpSynced, samples: _measurements.length }
}

// ─── Misc ────────────────────────────────────────────────────────────────────

export function getStore() { return store }
export function getBlobsCore() { return blobs?.core ?? null }
export function onRoomUpdate(cb) { _onUpdate = cb }
export function getTransportStatus() { return status() }
export function setNetworkOnline(online) { setOnline(online) }
export async function suspendRoom() { await suspend() }
export async function resumeRoom() { await resume({ keyPair, topic: roomTopic }) }

export async function destroy() {
  if (_ntpTimer) { clearTimeout(_ntpTimer); _ntpTimer = null }
  await destroyTransport()
  await base?.close()
  await bee?.close()
  await blobs?.core?.close()
  await store?.close()
  store = null; base = null; blobs = null; bee = null
  remotePeers.clear()
  channels.clear()
  _measurements.length = 0
  _bestMeasurement = null
  _pendingFirst = null
}
