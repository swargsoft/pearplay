import tcp from 'bare-tcp'
import os from 'bare-os'

const TCP_PORT = 42422
const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

let _tcpServer = null
let _onConn    = null
let _topicHex  = null
let _peers     = new Set()
let _destroyed = false
let _scanTimer = null
let _scanErrors = new Map()

export function startLan({ topic, onConn }) {
  _onConn   = onConn
  _topicHex = typeof topic === 'string' ? topic : topic.toString('hex')
  _destroyed = false

  console.error(ts(), '[lan] startLan called, topic prefix:', _topicHex.slice(0, 16))

  return new Promise((resolve, reject) => {
    console.error(ts(), '[lan] creating TCP server')

    try {
      _tcpServer = tcp.createServer((sock) => {
        const remoteIp = sock.remoteAddress
        console.error(ts(), '[lan] incoming TCP from', remoteIp)
        _readHandshake(sock, (err, theirTopic) => {
          if (err || theirTopic !== _topicHex) {
            console.error(ts(), '[lan] handshake fail from', remoteIp, err?.message || 'topic mismatch')
            try { sock.destroy() } catch {}
            return
          }
          if (_peers.has(remoteIp)) { try { sock.destroy() } catch {}; return }
          _peers.add(remoteIp)
          console.error(ts(), '[lan] peer accepted:', remoteIp)
          sock.on('error', () => {})
          sock.on('close', () => { _peers.delete(remoteIp) })
          _onConn(sock, false)  // server side = not initiator
        })
      })
    } catch (e) {
      console.error(ts(), '[lan] createServer threw:', e.message)
      return reject(e)
    }

    _tcpServer.on('error', (e) => {
      console.error(ts(), '[lan] server error:', e.message)
      reject(e)
    })

    _tcpServer.on('listening', () => {
      const addr = _tcpServer.address()
      console.error(ts(), '[lan] TCP server listening on', addr?.address + ':' + addr?.port)
      resolve()
      _scanSubnet()
    })

    console.error(ts(), '[lan] calling listen(', TCP_PORT, ', 0.0.0.0)')
    try {
      _tcpServer.listen(TCP_PORT, '0.0.0.0')
      console.error(ts(), '[lan] listen() called — waiting for listening event')
    } catch (e) {
      console.error(ts(), '[lan] listen() threw:', e.message)
      reject(e)
    }
  })
}

function _readHandshake(sock, cb) {
  let pending = null
  const finish = (err, topic) => {
    sock.removeListener('data', ondata)
    sock.removeListener('error', onerr)
    cb(err, topic)
  }
  const ondata = (chunk) => {
    const buf = pending ? Buffer.concat([pending, chunk]) : Buffer.from(chunk)
    const nl = buf.indexOf(0x0a) // '\n'
    if (nl === -1) { pending = buf; return }
    const line = buf.subarray(0, nl).toString().trim()
    const rest = buf.subarray(nl + 1)
    // The initiator may pipeline the Noise handshake into the same TCP packet
    // as the handshake line. Push those bytes back so NoiseSecretStream sees them.
    if (rest.length > 0) sock.unshift(rest)
    if (!line.startsWith('PEARPLAY:')) return finish(new Error('bad prefix'))
    finish(null, line.slice('PEARPLAY:'.length))
  }
  const onerr = (e) => finish(e)
  sock.on('data', ondata)
  sock.on('error', onerr)
}

function _getLocalSubnets() {
  const ifaces = os.networkInterfaces()
  const subnets = []
  for (const list of Object.values(ifaces)) {
    for (const iface of list) {
      if (iface.family === 'IPv4' && !iface.internal) {
        subnets.push({ localIp: iface.address, prefix: iface.address.split('.').slice(0, 3).join('.') })
      }
    }
  }
  return subnets
}

function _scanSubnet() {
  if (_destroyed) return
  const subnets = _getLocalSubnets()
  console.error(ts(), '[lan] scanning subnets:', subnets.map(s => s.prefix + '.x').join(', ') || '(none found)')
  _scanErrors = new Map()
  for (const { localIp, prefix } of subnets) {
    for (let i = 1; i <= 254; i++) {
      const ip = prefix + '.' + i
      if (ip === localIp || _peers.has(ip)) continue
      _tryConnect(ip)
    }
  }
  setTimeout(() => {
    if (_destroyed || _scanErrors.size === 0) return
    const summary = Array.from(_scanErrors.entries()).map(([k, v]) => `${k}:${v}`).join(', ')
    console.error(ts(), '[lan] scan errors:', summary)
  }, 2000)
  _scanTimer = setTimeout(_scanSubnet, 15000)
}

function _tryConnect(ip) {
  if (_destroyed) return
  const sock = tcp.createConnection(TCP_PORT, ip)
  sock.setTimeout(800)
  sock.on('connect', () => {
    sock.setTimeout(0)
    if (_peers.has(ip) || _destroyed) { try { sock.destroy() } catch {}; return }
    sock.write('PEARPLAY:' + _topicHex + '\n')
    _peers.add(ip)
    console.error(ts(), '[lan] outbound connected to', ip)
    sock.on('error', () => { _peers.delete(ip) })
    sock.on('close', () => { _peers.delete(ip) })
    _onConn(sock, true)  // client side = initiator
  })
  sock.on('timeout', () => { try { sock.destroy() } catch {} })
  sock.on('error', (err) => {
    const code = err?.code || err?.message || 'unknown'
    _scanErrors.set(code, (_scanErrors.get(code) || 0) + 1)
  })
}

export function lanPeerCount() { return _peers.size }

export async function destroyLan() {
  _destroyed = true
  if (_scanTimer) { clearTimeout(_scanTimer); _scanTimer = null }
  try { _tcpServer?.close() } catch {}
  _peers.clear()
  _tcpServer = null
}
