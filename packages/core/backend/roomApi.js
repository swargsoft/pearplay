import Corestore from 'corestore'
import Autobase from 'autobase'
import Hyperblobs from 'hyperblobs'
import Hyperbee from 'hyperbee'
import hyperCoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { initTransport, start, suspend, resume, destroy as destroyTransport, setOnline, status } from './transport.js'

let store = null
let base = null
let blobs = null
let bee = null
let manifest = null   // shared append-only core keyed from room topic — announces peer core keys
let keyPair = null
let roomTopic = null
let _onUpdate = null

// remote peers: beeKey hex -> { bee, blobCore }
const remotePeers = new Map()

// NTP
const NTP_MIN = 10
const NTP_ALPHA = 0.2
let ntpOffset = 0
let ntpSamples = []
let ntpSynced = false

// ─── Boot ────────────────────────────────────────────────────────────────────

export async function ready({ storage }) {
  store = new Corestore(storage)
  await store.ready()
  keyPair = hyperCoreCrypto.keyPair()

  // Dedicated core for blobs
  const blobCore = store.get({ name: 'audio-blobs' })
  await blobCore.ready()
  blobs = new Hyperblobs(blobCore)

  // Dedicated core for the file index
  const beeCore = store.get({ name: 'audio-index' })
  bee = new Hyperbee(beeCore, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await bee.ready()
}

// ─── Room ────────────────────────────────────────────────────────────────────

export async function joinRoom({ topic }) {
  roomTopic = Buffer.isBuffer(topic) ? topic : Buffer.from(topic, 'hex')

  // Own manifest: one block { coreKey, beeKey }, keyed from own pubkey+topic so
  // any peer who knows our pubkey can derive and replicate it.
  const manifestSeed = hyperCoreCrypto.hash([keyPair.publicKey, roomTopic])
  const manifestKP = hyperCoreCrypto.keyPair(manifestSeed)
  manifest = store.get({ keyPair: manifestKP })
  await manifest.ready()
  if (manifest.length === 0) {
    await manifest.append(JSON.stringify({
      coreKey: b4a.toString(blobs.core.key, 'hex'),
      beeKey: b4a.toString(bee.core.key, 'hex')
    }))
  }

  base = new Autobase(store, null, {
    apply: applyOp,
    open: (s) => s.get({ name: 'room-state' })
  })
  await base.ready()

  initTransport({
    keyPair,
    topic: roomTopic,
    onConn: async (conn) => {
      store.replicate(conn)
      // conn.remotePublicKey is the peer's noise public key — derive their manifest key
      const peerPubKey = conn.remotePublicKey
      if (!peerPubKey) return
      const peerSeed = hyperCoreCrypto.hash([peerPubKey, roomTopic])
      const peerManifestKey = hyperCoreCrypto.keyPair(peerSeed).publicKey
      setTimeout(() => _openPeerByManifestKey(peerManifestKey).catch(() => {}), 1500)
    }
  })

  await start()
}

async function _openPeerByManifestKey(manifestKey) {
  const remoteManifest = store.get({ key: manifestKey })
  await remoteManifest.ready()
  await remoteManifest.update({ wait: true })
  if (remoteManifest.length === 0) {
    console.error('[roomApi] remote manifest empty, retrying...')
    await new Promise(r => setTimeout(r, 2000))
    await remoteManifest.update({ wait: true })
  }
  if (remoteManifest.length === 0) return
  const block = await remoteManifest.get(0)
  const { coreKey, beeKey } = JSON.parse(b4a.toString(block))
  await _openRemotePeer({ coreKey, beeKey })
}

async function applyOp(batch) {
  for (const node of batch) {
    try {
      const op = JSON.parse(b4a.toString(node.value))
      if (op.type === 'ntp-reply') handleNtpReply(op)
      if (_onUpdate) _onUpdate(op)
    } catch {}
  }
}

async function _openRemotePeer({ coreKey, beeKey }) {
  if (remotePeers.has(beeKey)) return  // already tracking
  const localBeeKey = b4a.toString(bee.core.key, 'hex')
  if (beeKey === localBeeKey) return    // that's us

  const remoteBlob = store.get({ key: Buffer.from(coreKey, 'hex') })
  const remoteBeeCore = store.get({ key: Buffer.from(beeKey, 'hex') })
  await Promise.all([remoteBlob.ready(), remoteBeeCore.ready()])

  const remoteBee = new Hyperbee(remoteBeeCore, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await remoteBee.ready()
  remotePeers.set(beeKey, { bee: remoteBee, blobCore: remoteBlob })
  console.error('[roomApi] opened remote peer bee:', beeKey.slice(0, 8))
}

// ─── Audio ───────────────────────────────────────────────────────────────────

export async function addAudioFile({ name, buf }) {
  const blobId = await blobs.put(buf)
  const coreKey = b4a.toString(blobs.core.key, 'hex')
  const entry = { name, blobId, coreKey, size: buf.length, addedAt: Date.now() }
  await bee.put('/audio/' + name, entry)
  // fire-and-forget peer notification — don't await, autobase writer may not be ready yet
  base?.append(JSON.stringify({ type: 'track-added', name, coreKey, size: buf.length })).catch(() => {})
  return { name, blobId, coreKey }
}

// Returns { blobId, coreKey } for a given filename — renderer uses this to build the HTTP URL
export async function getAudioMeta({ name }) {
  const node = await bee.get('/audio/' + name)
  return node ? node.value : null
}

export async function listAudioFiles() {
  const seen = new Set()
  const entries = []

  const readBee = async (b) => {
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
  base?.append(JSON.stringify({ type: 'play', audioKey, serverTimeToExecute })).catch(() => {})
}

export async function schedulePause({ serverTimeToExecute }) {
  base?.append(JSON.stringify({ type: 'pause', serverTimeToExecute })).catch(() => {})
}

export async function appendToQueue({ audioKey, name }) {
  base?.append(JSON.stringify({ type: 'queue-add', audioKey, name })).catch(() => {})
}

// ─── NTP ─────────────────────────────────────────────────────────────────────

export async function sendNtpRequest() {
  const t0 = Date.now()
  await base.append(JSON.stringify({
    type: 'ntp-request', t0,
    from: keyPair.publicKey.toString('hex')
  }))
  return t0
}

function handleNtpReply({ t0, t1, t2, to }) {
  if (to !== keyPair.publicKey.toString('hex')) return
  const t3 = Date.now()
  const offset = ((t1 - t0) + (t2 - t3)) / 2
  ntpSamples.push(offset)
  if (ntpSamples.length > NTP_MIN) ntpSamples.shift()
  ntpOffset = ntpSamples.reduce((a, b, i) =>
    i === 0 ? b : a * (1 - NTP_ALPHA) + b * NTP_ALPHA, 0)
  ntpSynced = ntpSamples.length >= NTP_MIN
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
  await destroyTransport()
  await base?.close()
  await bee?.close()
  await blobs?.core?.close()
  await manifest?.close()
  await store?.close()
  store = null; base = null; blobs = null; bee = null; manifest = null
  remotePeers.clear()
}
