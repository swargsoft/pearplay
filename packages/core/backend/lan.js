// LAN discovery: bare-tcp only, no udx
// Every peer starts a TCP server on TCP_PORT and also tries to connect to TCP_PORT
// on every IP in the /24 subnet — whoever is listening accepts.
// Discovery message: "PEARPLAY:<topicHex>\n" sent on connect, verified before handing to roomApi.

import tcp from 'bare-tcp'
import os from 'bare-os'

const TCP_PORT = 42422

const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

let _tcpServer  = null
let _onConn     = null
let _topicHex   = null
let _peers      = new Set()
let _destroyed  = false
let _scanTimer  = null

export async function startLan({ topic, onConn }) {
  _onConn    = onConn
  _topicHex  = Buffer.isBuffer(topic) ? topic.toString('hex') : topic
  _destroyed = false

  // TCP server — accept and verify handshake
  _tcpServer = tcp.createServer((sock) => {
    const remoteIp = sock.remoteAddress
    console.error(ts(), '[lan] incoming TCP from', remoteIp)
    _readHandshake(sock, (err, theirTopic) => {
      if (err || theirTopic !== _topicHex) {
        console.error(ts(), '[lan] handshake failed from', remoteIp, err?.message || 'topic mismatch')
        sock.destroy()
        return
      }
      if (_peers.has(remoteIp)) { sock.destroy(); return }
      _peers.add(remoteIp)
      console.error(ts(), '[lan] peer accepted:', remoteIp)
      sock.on('error', () => {})
      sock.on('close', () => { _peers.delete(remoteIp) })
      _onConn(sock)
    })
  })
  _tcpServer.on('error', (e) => console.error(ts(), '[lan] server error:', e.message))

  await new Promise((resolve) => _tcpServer.listen(TCP_PORT, '0.0.0.0', resolve))
  console.error(ts(), '[lan] TCP server listening on port', TCP_PORT)

  _scanSubnet()
}

function _readHandshake(sock, cb) {
  let buf = ''
  const ondata = (chunk) => {
    buf += chunk.toString()
    const nl = buf.indexOf('\n')
    if (nl === -1) return
    sock.removeListener('data', ondata)
    sock.removeListener('error', onerr)
    const line = buf.slice(0, nl).trim()
    if (!line.startsWith('PEARPLAY:')) return cb(new Error('bad prefix'))
    cb(null, line.slice('PEARPLAY:'.length))
  }
  const onerr = (e) => cb(e)
  sock.on('data', ondata)
  sock.on('error', onerr)
}

function _getLocalIps() {
  const ifaces = os.networkInterfaces()
  const ips = []
  for (const list of Object.values(ifaces)) {
    for (const iface of list) {
      if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address)
    }
  }
  return ips
}

function _scanSubnet() {
  if (_destroyed) return
  const localIps = _getLocalIps()
  console.error(ts(), '[lan] local IPs:', localIps.join(', '))

  for (const localIp of localIps) {
    const parts = localIp.split('.')
    const prefix = parts.slice(0, 3).join('.')
    // scan .1–.254 skipping self
    for (let i = 1; i <= 254; i++) {
      const ip = prefix + '.' + i
      if (localIps.includes(ip)) continue
      if (_peers.has(ip)) continue
      _tryConnect(ip)
    }
  }

  // re-scan every 10s to pick up new peers
  _scanTimer = setTimeout(_scanSubnet, 10000)
}

function _tryConnect(ip) {
  const sock = tcp.createConnection(TCP_PORT, ip)
  sock.setTimeout(1000)
  sock.on('connect', () => {
    sock.setTimeout(0)
    if (_peers.has(ip) || _destroyed) { sock.destroy(); return }
    // send handshake
    sock.write('PEARPLAY:' + _topicHex + '\n')
    _peers.add(ip)
    console.error(ts(), '[lan] connected to', ip)
    sock.on('error', () => { _peers.delete(ip) })
    sock.on('close', () => { _peers.delete(ip) })
    _onConn(sock)
  })
  sock.on('timeout', () => sock.destroy())
  sock.on('error', () => {})  // most IPs won't have the server — silent
}

export function lanPeerCount() {
  return _peers.size
}

export async function destroyLan() {
  _destroyed = true
  if (_scanTimer) { clearTimeout(_scanTimer); _scanTimer = null }
  try { _tcpServer?.close() } catch {}
  _peers.clear()
  _tcpServer = null
}
