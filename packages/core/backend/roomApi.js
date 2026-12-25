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

// NTP
const NTP_MIN = 10
const NTP_ALPHA = 0.2
let ntpOffset = 0
let ntpSamples = []
let ntpSynced = false
let _ntpTimer = null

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

      // Open a named protomux channel — completely separate from corestore replication
      const mux = Protomux.from(conn)
      const ch = mux.createChannel({
        protocol: 'pearplay/v1',
        onopen () {
          // send hello with our core keys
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
            encoding: c.raw,
            onmessage (raw, ch) {
              try {
                const msg = JSON.parse(b4a.toString(raw))
                if (msg.beeKey && msg.coreKey) {
                  console.error('[roomApi] received hello from peer, beeKey:', msg.beeKey.slice(0, 8))
                  _openRemotePeer(msg).then(() => {
                    if (_onUpdate) _onUpdate({ type: 'track-added' })
                  }).catch(e => console.error('[roomApi] openRemotePeer err:', e.message))
                } else if (msg.type === 'ntp-ping') {
                  ch.messages[0].send(b4a.from(JSON.stringify({ type: 'ntp-pong', t0: msg.t0, t1: Date.now(), t2: Date.now() })))
                } else if (msg.type === 'ntp-pong') {
                  handleNtpPong(msg)
                } else if (msg.type === 'play' || msg.type === 'pause') {
                  if (_onUpdate) _onUpdate(msg)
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

function _broadcast (msg) {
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

export async function schedulePlay({ audioKey, serverTimeToExecute }) {
  _broadcast({ type: 'play', audioKey, serverTimeToExecute })
}

export async function schedulePause({ serverTimeToExecute }) {
  _broadcast({ type: 'pause', serverTimeToExecute })
}

export async function appendToQueue({ audioKey, name }) {}

// ─── NTP ─────────────────────────────────────────────────────────────────────

export function startNtp() {
  if (_ntpTimer) return
  _ntpTimer = setInterval(() => {
    if (channels.size === 0) return
    _broadcast({ type: 'ntp-ping', t0: Date.now() })
  }, 2000)
}

function handleNtpPong({ t0, t1, t2 }) {
  const t3 = Date.now()
  const offset = ((t1 - t0) + (t2 - t3)) / 2
  ntpSamples.push(offset)
  if (ntpSamples.length > NTP_MIN) ntpSamples.shift()
  ntpOffset = ntpSamples.reduce((a, b, i) =>
    i === 0 ? b : a * (1 - NTP_ALPHA) + b * NTP_ALPHA, 0)
  ntpSynced = ntpSamples.length >= NTP_MIN
  console.error('[roomApi] ntp sample', ntpSamples.length + '/' + NTP_MIN, 'offset:', ntpOffset.toFixed(1) + 'ms')
}

export function getNtpState() {
  return { offset: ntpOffset, synced: ntpSynced, samples: ntpSamples.length }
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
  if (_ntpTimer) { clearInterval(_ntpTimer); _ntpTimer = null }
  await destroyTransport()
  await base?.close()
  await bee?.close()
  await blobs?.core?.close()
  await store?.close()
  store = null; base = null; blobs = null; bee = null
  remotePeers.clear()
  channels.clear()
}
