import Hyperswarm from 'hyperswarm'
import BluetoothSwarm from 'ble-swarm'
import net from 'bare-tcp'

const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

// Hyperswarm bootstrap nodes (default DHT)
const DHT_BOOTSTRAP = undefined   // undefined = use default public DHT
// mDNS-only: empty bootstrap disables DHT, uses LAN multicast only
const LAN_BOOTSTRAP = []

// 'auto' | 'internet' | 'lan' | 'ble'
let _manualMode = 'auto'


let sw       = null
let _onConn  = null
let _keyPair = null
let _topic   = null
let _internetOnline = false
let _probeTimer = null

// ─── Internet probe ───────────────────────────────────────────────────────────
// TCP connect to 8.8.8.8:53 — fast, no DNS needed, works on all platforms

function _checkInternet() {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    const timer = setTimeout(() => { socket.destroy(); finish(false) }, PROBE_TIMEOUT_MS)
    const socket = net.connect(53, '8.8.8.8')
    socket.on('connect', () => { clearTimeout(timer); socket.destroy(); finish(true) })
    socket.on('error',   () => { clearTimeout(timer); finish(false) })
  })
}

// ─── Hyperswarm lifecycle ─────────────────────────────────────────────────────

function _makeSwarm(bootstrap) {
  const s = new Hyperswarm({ keyPair: _keyPair, bootstrap })
  s.join(_topic)
  s.on('connection', (conn) => _onConn(conn, bootstrap === LAN_BOOTSTRAP ? 'lan' : 'internet'))
  return s
}

async function _applyNetworkMode(online) {
  if (online === _internetOnline && sw !== null) return  // no change

  const wasOnline = _internetOnline
  _internetOnline = online

  if (sw) {
    await sw.destroy().catch(() => {})
    sw = null
  }

  if (online) {
    console.error(ts(), '[transport] internet available — using DHT + LAN')
    sw = _makeSwarm(DHT_BOOTSTRAP)
  } else {
    console.error(ts(), '[transport] no internet — using LAN mDNS only')
    sw = _makeSwarm(LAN_BOOTSTRAP)
  }
}

async function _probe() {
  // manual override skips internet check
  if (_manualMode === 'internet') {
    await _applyNetworkMode(true)
  } else if (_manualMode === 'lan') {
    await _applyNetworkMode(false)
  } else if (_manualMode === 'ble') {
    // destroy hyperswarm entirely, BLE only
    if (sw) { await sw.destroy().catch(() => {}); sw = null }
    console.error(ts(), '[transport] BLE-only mode')
  } else {
    // auto: probe internet
    const online = await _checkInternet()
    await _applyNetworkMode(online)
  }
  _probeTimer = setTimeout(_probe, INTERNET_PROBE_MS)
}

export function setMode(mode) {
  _manualMode = mode
  clearTimeout(_probeTimer)
  _probeTimer = null
  _probe()  // apply immediately
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function initTransport({ keyPair, topic, onConn }) {
  _onConn  = onConn
  _keyPair = keyPair
  _topic   = topic

  bt = new BluetoothSwarm({ keyPair, topic, online: false })
  bt.on('connection', (conn) => _onConn(conn, 'ble'))
}

export async function start() {
  // BLE — always on as last-resort fallback
  if (bt?.supported) await bt.start()

  // probe internet, start appropriate Hyperswarm mode, then keep re-probing
  await _probe()
}

export function setOnline(online) {
  bt?.setOnline(online)
}

export async function suspend() {
  clearTimeout(_probeTimer)
  _probeTimer = null
  await bt?.suspend()
  await sw?.destroy()
  sw = null
}

export async function resume({ keyPair, topic }) {
  _keyPair = keyPair
  _topic   = topic
  await bt?.resume()
  // restart probe cycle — will recreate sw in correct mode
  await _probe()
}

export async function destroy() {
  clearTimeout(_probeTimer)
  _probeTimer = null
  await bt?.destroy()
  await sw?.destroy()
  bt = null
  sw = null
}

export function status() {
  const swMode = _manualMode !== 'auto' ? _manualMode : (_internetOnline ? 'internet' : 'lan')
  return {
    ble: bt ? { state: bt.state, peers: bt.peers.size, supported: bt.supported } : null,
    hyperswarm: sw ? { peers: sw.connections.size, mode: swMode } : { peers: 0, mode: swMode }
  }
}
