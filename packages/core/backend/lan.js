// LAN discovery: UDP broadcast + bare-tcp
// Uses udx-native socket for UDP broadcast (already a dep via hyperswarm)
// Uses bare-tcp createServer/createConnection for the actual connection
//
// Host:   binds TCP on TCP_PORT, broadcasts "PEARPLAY:<topicHex>" every 2s via UDP
// Joiner: listens on UDP DISC_PORT, on topic match TCP-connects to host IP

import UDX from 'udx-native'
import tcp from 'bare-tcp'

const DISC_PORT = 42421
const TCP_PORT  = 42422
const BCAST     = '255.255.255.255'
const PREFIX    = 'PEARPLAY:'

const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

let _udx        = null
let _udxSocket  = null
let _tcpServer  = null
let _bcastTimer = null
let _onConn     = null
let _topicHex   = null
let _peers      = new Set()
let _destroyed  = false

export async function startLan({ topic, onConn }) {
  _onConn    = onConn
  _topicHex  = Buffer.isBuffer(topic) ? topic.toString('hex') : topic
  _destroyed = false

  // ── UDP socket for broadcast send + receive ──────────────────────────────
  _udx = new UDX()
  _udxSocket = _udx.createSocket()

  _udxSocket.on('message', (msg, addr) => {
    const str = msg.toString()
    if (!str.startsWith(PREFIX)) return
    const remoteTopic = str.slice(PREFIX.length).trim()
    if (remoteTopic !== _topicHex) return
    const remoteIp = addr.host
    if (_peers.has(remoteIp)) return
    console.error(ts(), '[lan] discovered peer at', remoteIp, '— connecting TCP')
    _peers.add(remoteIp)
    _connectTcp(remoteIp)
  })

  _udxSocket.on('error', (e) => console.error(ts(), '[lan] udx error:', e.message))

  await new Promise((resolve, reject) => {
    _udxSocket.bind(DISC_PORT, '0.0.0.0', (err) => err ? reject(err) : resolve())
  })
  console.error(ts(), '[lan] UDP bound on port', DISC_PORT)

  // ── TCP server — accept connections from peers who discovered us ─────────
  _tcpServer = tcp.createServer((sock) => {
    const remoteIp = sock.remoteAddress
    console.error(ts(), '[lan] incoming TCP from', remoteIp)
    _peers.add(remoteIp)
    sock.on('error', (e) => console.error(ts(), '[lan] tcp sock error:', e.message))
    sock.on('close', () => { _peers.delete(remoteIp); console.error(ts(), '[lan] tcp closed:', remoteIp) })
    _onConn(sock)
  })

  _tcpServer.on('error', (e) => console.error(ts(), '[lan] tcp server error:', e.message))

  await new Promise((resolve, reject) => {
    _tcpServer.listen(TCP_PORT, '0.0.0.0', (err) => err ? reject(err) : resolve())
  })
  console.error(ts(), '[lan] TCP server listening on port', TCP_PORT)

  _startBroadcast()
}

function _startBroadcast() {
  const msg = Buffer.from(PREFIX + _topicHex)
  const send = () => {
    if (_destroyed) return
    console.error(ts(), '[lan] broadcasting on', BCAST + ':' + DISC_PORT)
    try { _udxSocket.send(msg, DISC_PORT, BCAST) } catch (e) {
      console.error(ts(), '[lan] broadcast send error:', e.message)
    }
    _bcastTimer = setTimeout(send, 2000)
  }
  send()
}

function _connectTcp(ip) {
  const sock = tcp.createConnection(TCP_PORT, ip, () => {
    console.error(ts(), '[lan] TCP connected to', ip)
    _onConn(sock)
  })
  sock.on('error', (e) => {
    console.error(ts(), '[lan] tcp connect error to', ip + ':', e.message)
    _peers.delete(ip)
  })
  sock.on('close', () => { _peers.delete(ip); console.error(ts(), '[lan] tcp closed:', ip) })
}

export function lanPeerCount() {
  return _peers.size
}

export async function destroyLan() {
  _destroyed = true
  if (_bcastTimer) { clearTimeout(_bcastTimer); _bcastTimer = null }
  try { _udxSocket?.close() } catch {}
  try { _tcpServer?.close() } catch {}
  _peers.clear()
  _udxSocket = null
  _tcpServer = null
  _udx = null
}
