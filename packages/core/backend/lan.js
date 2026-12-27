// LAN discovery: UDP broadcast + bare-tcp connections
// Host: broadcasts PEARPLAY:<topicHex> every 2s on port DISC_PORT
// Joiner: listens on DISC_PORT, on match connects TCP to host IP:TCP_PORT
// Both sides call onConn(tcpSocket) when a connection is established

import UDX from 'udx-native'
import TCP from 'bare-tcp'

const DISC_PORT = 42421   // UDP broadcast discovery
const TCP_PORT  = 42422   // TCP connection port

const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

const BCAST_ADDR = '255.255.255.255'
const PREFIX     = 'PEARPLAY:'

let _udx        = null
let _udxSocket  = null
let _tcpServer  = null
let _bcastTimer = null
let _onConn     = null
let _topicHex   = null
let _peers      = new Set()   // connected remote IPs (avoid duplicates)
let _destroyed  = false

export function startLan({ topic, onConn }) {
  _onConn   = onConn
  _topicHex = Buffer.isBuffer(topic) ? topic.toString('hex') : topic
  _destroyed = false

  _udx = new UDX()
  _udxSocket = _udx.createSocket()

  _udxSocket.on('message', (msg, addr) => {
    const str = msg.toString()
    if (!str.startsWith(PREFIX)) return
    const remoteTopic = str.slice(PREFIX.length).trim()
    if (remoteTopic !== _topicHex) return
    const remoteIp = addr.host
    if (_peers.has(remoteIp)) return
    console.error(ts(), '[lan] discovered peer via UDP broadcast from', remoteIp, '— connecting TCP')
    _peers.add(remoteIp)
    _connectTcp(remoteIp)
  })

  _udxSocket.on('error', (e) => console.error(ts(), '[lan] udx socket error:', e.message))

  _udxSocket.bind(DISC_PORT, '0.0.0.0')
  console.error(ts(), '[lan] UDP socket bound on port', DISC_PORT)

  // TCP server — accept incoming connections from peers who discovered us
  _tcpServer = new TCP.Server()
  _tcpServer.on('connection', (sock) => {
    const remoteIp = sock.remoteAddress
    console.error(ts(), '[lan] incoming TCP connection from', remoteIp)
    _peers.add(remoteIp)
    sock.on('error', (e) => console.error(ts(), '[lan] tcp conn error:', e.message))
    sock.on('close', () => { _peers.delete(remoteIp); console.error(ts(), '[lan] tcp conn closed:', remoteIp) })
    _onConn(sock)
  })
  _tcpServer.on('error', (e) => console.error(ts(), '[lan] tcp server error:', e.message))
  _tcpServer.listen(TCP_PORT, '0.0.0.0', () => {
    console.error(ts(), '[lan] TCP server listening on port', TCP_PORT)
    _startBroadcast()
  })
}

function _startBroadcast() {
  const msg = Buffer.from(PREFIX + _topicHex)
  const send = () => {
    if (_destroyed) return
    console.error(ts(), '[lan] broadcasting presence on', BCAST_ADDR + ':' + DISC_PORT)
    _udxSocket.send(msg, DISC_PORT, BCAST_ADDR)
    _bcastTimer = setTimeout(send, 2000)
  }
  send()
}

function _connectTcp(ip) {
  const sock = new TCP.Socket()
  sock.on('error', (e) => {
    console.error(ts(), '[lan] tcp connect error to', ip + ':', e.message)
    _peers.delete(ip)
  })
  sock.on('close', () => { _peers.delete(ip); console.error(ts(), '[lan] tcp conn closed:', ip) })
  sock.connect(TCP_PORT, ip, () => {
    console.error(ts(), '[lan] TCP connected to', ip)
    _onConn(sock)
  })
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
