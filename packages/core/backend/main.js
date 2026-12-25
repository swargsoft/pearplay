/* global Bare, BareKit */
import FramedStream from 'framed-stream'
import * as roomApi from './roomApi.js'

const platform = Bare.platform
const isMobile = platform === 'android' || platform === 'ios'
const ipc = isMobile ? BareKit.IPC : Bare.IPC
const pipe = new FramedStream(ipc)

const handlers = {}
const on = (cmd, fn) => { handlers[cmd] = fn }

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

if (!isMobile) {
  const shutdown = () => roomApi.destroy().catch(() => {}).finally(() => Bare.exit(0))
  ipc.on('end', shutdown)
  ipc.on('close', shutdown)
}

if (isMobile) {
  Bare.on('suspend', () => roomApi.suspendRoom().catch(() => {}))
  Bare.on('wakeup', () => roomApi.resumeRoom().catch(() => {}))
  Bare.on('resume', () => roomApi.resumeRoom().catch(() => {}))
}

// ─── Handlers ────────────────────────────────────────────────────────────────

on('ready', async ({ storage }) => {
  await roomApi.ready({ storage })
  return { done: true }
})

on('joinRoom', async ({ topic }) => {
  await roomApi.joinRoom({ topic })
  return { done: true }
})

// Audio — add file (buf sent as base64 string over JSON)
on('addAudioFile', async ({ name, bufBase64 }) => {
  const buf = Buffer.from(bufBase64, 'base64')
  const key = await roomApi.addAudioFile({ name, buf })
  return { done: true, key }
})

// Audio — get file bytes (returns base64)
on('getAudioFile', async ({ key }) => {
  const buf = await roomApi.getAudioFile({ key })
  return { buf: buf ? buf.toString('base64') : null }
})

// Audio — list all files
on('listAudioFiles', async () => {
  const files = await roomApi.listAudioFiles()
  return { files }
})

on('appendToQueue', async ({ audioKey, name }) => {
  await roomApi.appendToQueue({ audioKey, name })
  return { done: true }
})

on('schedulePlay', async ({ audioKey, serverTimeToExecute }) => {
  await roomApi.schedulePlay({ audioKey, serverTimeToExecute })
  return { done: true }
})

on('schedulePause', async ({ serverTimeToExecute }) => {
  await roomApi.schedulePause({ serverTimeToExecute })
  return { done: true }
})

on('getNtpState', async () => roomApi.getNtpState())
on('getTransportStatus', async () => roomApi.getTransportStatus())

on('setNetworkOnline', async ({ online }) => {
  roomApi.setNetworkOnline(online)
  return { done: true }
})

on('destroy', async () => {
  await roomApi.destroy()
  return { done: true }
})

// Signal renderer that worker is ready
pipe.write(JSON.stringify({ event: 'worker-ready' }))
