const FramedStream = require('framed-stream')
const path = require('bare-path')
const dir = require('bare-storage')
const { isBareKit } = require('which-runtime')
const BlobServer = require('hypercore-blob-server')

const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

const argv = (i) => Bare.argv[i + (isBareKit ? 0 : 2)]
const storage = path.join(argv(4) || dir.persistent(), 'pearplay')

const pipe = new FramedStream(Bare.IPC)
const handlers = {}
const on = (cmd, fn) => { handlers[cmd] = fn }

let blobServer = null
let roomApi = null

pipe.on('data', async (data) => {
  let msg
  try { msg = JSON.parse(data.toString()) } catch { return }
  const { id, cmd, payload } = msg
  const handler = handlers[cmd]
  if (!handler) return
  try {
    const result = await handler(payload || {})
    pipe.write(JSON.stringify({ id, result }))
  } catch (e) {
    pipe.write(JSON.stringify({ id, error: e.message }))
  }
})

// dynamic import() works for ESM from a CJS context in Bare
import('@pearplay/core/backend/roomApi.js')
  .then(async (mod) => {
    roomApi = mod
    console.error(ts(), '[worker] roomApi loaded, calling ready...')
    await roomApi.ready({ storage })
    console.error(ts(), '[worker] ready done, starting blob server...')
    blobServer = new BlobServer(roomApi.getStore(), { anyPort: true, host: '127.0.0.1' })
    await blobServer.listen()
    const blobOrigin = `http://${blobServer.host}:${blobServer.port}`
    console.error(ts(), '[worker] blob server listening on', blobOrigin)
    pipe.write(JSON.stringify({ event: 'worker-ready', blobOrigin }))
  })
  .catch((e) => {
    console.error(ts(), '[worker] boot error:', e.message, e.stack)
    pipe.write(JSON.stringify({ event: 'worker-error', error: e.message }))
  })

on('joinRoom', async ({ topic }) => {
  await roomApi.joinRoom({ topic })
  roomApi.startNtp()
  roomApi.onRoomUpdate((op) => {
    if (op.type === 'track-added') pipe.write(JSON.stringify({ event: 'track-added', name: op.name }))
    if (op.type === 'play') {
      const { offset } = roomApi.getNtpState()
      const delayMs = Math.max(0, op.serverTimeToExecute - (Date.now() + offset))
      pipe.write(JSON.stringify({ event: 'play', audioKey: op.audioKey, delayMs, position: op.position }))
    }
    if (op.type === 'pause') {
      const { offset } = roomApi.getNtpState()
      const delayMs = Math.max(0, op.serverTimeToExecute - (Date.now() + offset))
      pipe.write(JSON.stringify({ event: 'pause', delayMs }))
    }
    if (op.type === 'sync') {
      pipe.write(JSON.stringify({ event: 'sync', audioKey: op.audioKey, position: op.position, serverTime: op.serverTime }))
    }
    if (op.type === 'peer-ready') {
      pipe.write(JSON.stringify({ event: 'peer-ready', beeKey: op.beeKey }))
    }
  })
  return { done: true }
})

on('addAudioFile', async ({ name, buf }) => {
  console.error(ts(), '[worker] addAudioFile', name, buf?.length, 'bytes')
  roomApi.pauseNtp()  // stays paused until joiner sends peer-ready (blob fully downloaded)
  const buffer = Buffer.from(buf)
  const { blobId, coreKey } = await roomApi.addAudioFile({ name, buf: buffer })
  console.error(ts(), '[worker] stored in blobs')
  const url = blobServer.getLink(Buffer.from(coreKey, 'hex'), {
    blob: blobId,
    name,
    type: 'audio/mpeg'
  })
  console.error(ts(), '[worker] url:', url)
  return { done: true, name, url }
})

on('getAudioMeta', async ({ name }) => {
  const meta = await roomApi.getAudioMeta({ name })
  if (!meta) return { url: null }
  const url = blobServer.getLink(Buffer.from(meta.coreKey, 'hex'), {
    blob: meta.blobId,
    name: meta.name,
    type: 'audio/mpeg'
  })
  return { url }
})

on('listAudioFiles', async () => {
  const files = await roomApi.listAudioFiles()
  const withUrls = files.map(f => ({
    name: f.name,
    size: f.size,
    url: blobServer.getLink(Buffer.from(f.coreKey, 'hex'), {
      blob: f.blobId,
      name: f.name,
      type: 'audio/mpeg'
    })
  }))
  return { files: withUrls }
})

on('appendToQueue', async ({ audioKey, name }) => {
  await roomApi.appendToQueue({ audioKey, name })
  return { done: true }
})

on('broadcastSync', ({ audioKey, position }) => {
  roomApi.broadcastSync({ audioKey, position })
  return { done: true }
})

on('broadcastPeerReady', () => {
  roomApi.broadcastPeerReady()
  // joiner confirmed blob downloaded — safe to resume NTP on host
  roomApi.resumeNtp()
  return { done: true }
})

on('pauseNtp', () => { roomApi.pauseNtp(); return { done: true } })
on('resumeNtp', () => { roomApi.resumeNtp(); return { done: true } })

on('schedulePlay', async ({ audioKey, delayMs, position }) => {
  await roomApi.schedulePlay({ audioKey, serverTimeToExecute: Date.now() + delayMs, position })
  return { done: true }
})

on('schedulePause', async ({ delayMs }) => {
  await roomApi.schedulePause({ serverTimeToExecute: Date.now() + delayMs })
  return { done: true }
})

on('getNtpState', async () => roomApi.getNtpState())
on('getTransportStatus', async () => roomApi.getTransportStatus())

on('setNetworkOnline', async ({ online }) => {
  roomApi.setNetworkOnline(online)
  return { done: true }
})

on('destroy', async () => {
  await blobServer?.close()
  await roomApi.destroy()
  return { done: true }
})
