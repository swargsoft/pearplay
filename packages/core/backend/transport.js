import Hyperswarm from 'hyperswarm'
import BluetoothSwarm from 'ble-swarm'

const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

const DHT_BOOTSTRAP = undefined  // default public DHT
const LAN_BOOTSTRAP = []          // mDNS only, no DHT

const INTERNET_PROBE_MS = 30_000
const PROBE_TIMEOUT_MS  = 3_000

// 'auto' | 'internet' | 'lan' | 'ble'
let _manualMode = 'auto'

let bt              = null
let sw              = null
let _onConn         = null
let _keyPair        = null
let _topic          = null
let _internetOnline = false
let _probeTimer     = null

// ─── Internet probe ───────────────────────────────────────────────────────────
// Spin up a throwaway Hyperswarm and check if it reaches any DHT bootstrap node.
// Uses only modules already in the dependency tree — no bare-tcp needed.

function _checkInternet() {
  return new Promise((resolve) => {
    let resolved = false
    const done = (v) => { if (!resolved) { resolved = true; resolve(v) } }

    let probe
    try {
      probe = new Hyperswarm({ keyPair: _keyPair })
      probe.on('error', () => {})
    } catch {
      return done(false)
    }

    const interval = setInterval(() => {
      if (probe.dht?.nodes?.size > 0) {
        clearInterval(interval)
        clearTimeout(timer)
        probe.destroy().catch(() => {})
        done(true)
      }
    }, 200)

    const timer = setTimeout(() => {
      clearInterval(interval)
      probe.destroy().catch(() => {})
      done(false)
    }, PROBE_TIMEOUT_MS)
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
  if (online === _internetOnline && sw !== null) return
  _internetOnline = online
  if (sw) { await sw.destroy().catch(() => {}); sw = null }
  if (online) {
    console.error(ts(), '[transport] internet — DHT mode')
    sw = _makeSwarm(DHT_BOOTSTRAP)
  } else {
    console.error(ts(), '[transport] no internet — LAN mDNS mode')
    sw = _makeSwarm(LAN_BOOTSTRAP)
  }
}

async function _probe() {
  if (_manualMode === 'internet') {
    await _applyNetworkMode(true)
  } else if (_manualMode === 'lan') {
    await _applyNetworkMode(false)
  } else if (_manualMode === 'ble') {
    if (sw) { await sw.destroy().catch(() => {}); sw = null }
    console.error(ts(), '[transport] BLE-only mode')
  } else {
    const online = await _checkInternet()
    await _applyNetworkMode(online)
  }
  _probeTimer = setTimeout(_probe, INTERNET_PROBE_MS)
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
  if (bt?.supported) await bt.start()
  await _probe()
}

export function setOnline(online) {
  bt?.setOnline(online)
}

export function setMode(mode) {
  _manualMode = mode
  clearTimeout(_probeTimer)
  _probeTimer = null
  _probe()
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
    hyperswarm: { peers: sw?.connections?.size ?? 0, mode: swMode }
  }
}
