const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

import Corestore from 'corestore'
import Autobase from 'autobase'
import Hyperblobs from 'hyperblobs'
import Hyperbee from 'hyperbee'
import hyperCoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import Protomux from 'protomux'
import c from 'compact-encoding'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { initTransport, start, suspend, resume, destroy as destroyTransport, setOnline, status } from './transport.js'

let store = null
let base = null
let blobs = null
let bee = null
let keyPair = null
let roomTopic = null
let _onUpdate = null

// open protomux channels for broadcasting play/pause
const channels = new Set()
// separate ntp-only channels — never share queue with data traffic
const ntpChannels = new Set()

// remote peers: beeKey hex -> { bee, blobCore }
const remotePeers = new Map()

// ─── NTP state ───────────────────────────────────────────────────────────────
const NTP_MAX          = 16    // measurements window
const NTP_INITIAL_MS   = 50    // fast burst interval
const NTP_STEADY_MS    = 2500  // steady state interval
const PROBE_GAP_MS     = 25    // gap between probe pair (avoids TCP coalescing)
const PROBE_GAP_TOL_MS = 15    // purity tolerance (loosened for BLE radio jitter)
const NTP_RTT_CAP_MS   = 500   // discard any RTT above this — blob/GC congestion, not clock

let ntpOffset  = 0
let ntpSynced  = false
let _ntpTimer  = null
let _ntpPaused = false          // true while blob transfer is in progress
let _ntpPauseCount = 0          // ref-count so nested pause/resume works correctly
let _probeCounter = 0
let _pendingFirst = null        // first probe of a pair waiting for second
const _measurements = []        // { rtt, offset } — pure pairs only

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

export async function joinRoom({ topic, mode = 'internet' }) {
  console.error(ts(), '[roomApi] joinRoom start, mode:', mode)

  if (mode === 'lan') {
    // LAN: no DHT, no Autobase — just start TCP discovery and replicate corestore directly
    await initTransport({
      keyPair,
      topic: 'pearplay-lan',
      mode: 'lan',
      onConn: (rawSock, isInitiator) => {
        console.error(ts(), '[roomApi] lan conn received, initiator:', isInitiator)
        const noiseStream = new NoiseSecretStream(isInitiator, rawSock, { keyPair })
        noiseStream.on('error', (e) => console.error(ts(), '[roomApi] lan noise error:', e.message))
        store.replicate(noiseStream)
        _setupProtomux(noiseStream)
      }
    })
    console.error(ts(), '[roomApi] lan started')
    await start()
    return
  }

  roomTopic = Buffer.isBuffer(topic) ? topic : Buffer.from(topic, 'hex')

  base = new Autobase(store, null, {
    apply: applyOp,
    open: (s) => s.get({ name: 'room-state' })
  })
  await base.ready()

  await initTransport({
    keyPair,
    topic: roomTopic,
    mode,
    onConn: (conn, transport) => {
      console.error(ts(), '[roomApi] onConn fired, transport:', transport)
      store.replicate(conn)
      conn.on('error', () => {})
      _setupProtomux(conn)
    }
  })

  await start()
}

function _setupProtomux(conn) {
  const mux = Protomux.from(conn)
  const ch = mux.createChannel({
    protocol: 'pearplay/v1',
    onopen () {
      const hello = JSON.stringify({
        coreKey: b4a.toString(blobs.core.key, 'hex'),
        beeKey: b4a.toString(bee.core.key, 'hex')
      })
      this.messages[0].send(b4a.from(hello))
      console.error(ts(), '[roomApi] sent hello, beeKey:', b4a.toString(bee.core.key, 'hex').slice(0, 8))
      channels.add(this)
    },
    onclose () { channels.delete(this) },
    messages: [{
      encoding: c.raw,
      onmessage (raw) {
        try {
          const msg = JSON.parse(b4a.toString(raw))
          if (msg.beeKey && msg.coreKey) {
            console.error(ts(), '[roomApi] received hello from peer, beeKey:', msg.beeKey.slice(0, 8))
            _openRemotePeer(msg).then(() => {
              if (_onUpdate) _onUpdate({ type: 'track-added' })
            }).catch(e => console.error(ts(), '[roomApi] openRemotePeer err:', e.message))
          } else if (msg.type === 'play' || msg.type === 'pause') {
            if (_onUpdate) _onUpdate(msg)
          } else if (msg.type === 'peer-ready') {
            if (_onUpdate) _onUpdate({ type: 'peer-ready', beeKey: msg.beeKey })
          }
        } catch {}
      }
    }]
  })
  if (ch) ch.open()

  const ntpCh = mux.createChannel({
    protocol: 'pearplay/ntp',
    onopen () { ntpChannels.add(this) },
    onclose () { ntpChannels.delete(this) },
    messages: [{
      encoding: c.raw,
      onmessage (raw, ntpCh) {
        try {
          const msg = JSON.parse(b4a.toString(raw))
          if (msg.type === 'ntp-ping') {
            const t1 = Date.now()
            ntpCh.messages[0].send(b4a.from(JSON.stringify({
              type: 'ntp-pong', t0: msg.t0, t1, t2: Date.now(),
              groupId: msg.groupId, idx: msg.idx
            })))
          } else if (msg.type === 'ntp-pong') {
            _handleNtpPong(msg)
          }
        } catch {}
      }
    }]
  })
  if (ntpCh) ntpCh.open()
}

function _broadcast(msg) {
  const data = b4a.from(JSON.stringify(msg))
  for (const ch of channels) {
    try { ch.messages[0].send(data) } catch {}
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
  console.error(ts(), '[roomApi] opened remote peer bee:', beeKey.slice(0, 8))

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

export async function schedulePlay({ audioKey, serverTimeToExecute, position }) {
  _broadcast({ type: 'play', audioKey, serverTimeToExecute, position })
}

export async function schedulePause({ serverTimeToExecute }) {
  _broadcast({ type: 'pause', serverTimeToExecute })
}

export async function appendToQueue({ audioKey, name }) {}

export function broadcastPeerReady() {
  _broadcast({ type: 'peer-ready', beeKey: b4a.toString(bee.core.key, 'hex') })
}

export function broadcastSync({ audioKey, position }) {
  _broadcast({ type: 'sync', audioKey, position, serverTime: Date.now() })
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

export function pauseNtp() {
  _ntpPauseCount++
  if (_ntpPaused) return
  _ntpPaused = true
  console.error(ts(), '[ntp] paused (blob transfer in progress)')
}

export function resumeNtp() {
  if (_ntpPauseCount > 0) _ntpPauseCount--
  if (_ntpPauseCount > 0) return  // still nested
  _ntpPaused = false
  _pendingFirst = null
  console.error(ts(), '[ntp] resumed')
}

function _scheduleNtp() {
  const interval = _measurements.length < NTP_MAX ? NTP_INITIAL_MS : NTP_STEADY_MS
  _ntpTimer = setTimeout(() => {
    _sendProbePair()
    _scheduleNtp()
  }, interval)
}

function _sendProbePair() {
  if (ntpChannels.size === 0 || _ntpPaused) return
  const groupId = _probeCounter++
  const data0 = b4a.from(JSON.stringify({ type: 'ntp-ping', t0: Date.now(), groupId, idx: 0 }))
  for (const ch of ntpChannels) { try { ch.messages[0].send(data0) } catch {} }
  setTimeout(() => {
    if (ntpChannels.size === 0) return
    const data1 = b4a.from(JSON.stringify({ type: 'ntp-ping', t0: Date.now(), groupId, idx: 1 }))
    for (const ch of ntpChannels) { try { ch.messages[0].send(data1) } catch {} }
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
    console.error(ts(), '[ntp] impure pair drift:', drift.toFixed(1) + 'ms — discarded')
    return
  }

  // pure pair — keep lower-RTT measurement
  const best = first.rtt <= m.rtt ? first : m

  // sanity cap: blob fetch / GC can block BLE radio, making both probes equally
  // delayed — passes purity check but RTT is thousands of ms. Discard.
  if (best.rtt > NTP_RTT_CAP_MS) {
    console.error(ts(), '[ntp] congested pair rtt:', best.rtt.toFixed(1) + 'ms — discarded (>' + NTP_RTT_CAP_MS + 'ms cap)')
    return
  }

  if (_measurements.length >= NTP_MAX) _measurements.shift()
  _measurements.push(best)

  // min-RTT selection across window (queuing only adds delay, never subtracts)
  let minRtt = Infinity
  for (const s of _measurements) {
    if (s.rtt < minRtt) { minRtt = s.rtt; ntpOffset = s.offset }
  }
  ntpSynced = _measurements.length >= 4  // usable after 4 pure pairs; window keeps refining

  console.error(ts(), '[ntp] pure pair rtt:', best.rtt.toFixed(1) + 'ms offset:', ntpOffset.toFixed(1) + 'ms samples:', _measurements.length + '/' + NTP_MAX)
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
  ntpChannels.clear()
  _measurements.length = 0
  _pendingFirst = null
}
