import Hyperswarm from 'hyperswarm'
import BluetoothSwarm from 'ble-swarm'
import { startLan, destroyLan, lanPeerCount } from './lan.js'

const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

let bt       = null
let sw       = null
let _onConn  = null
let _mode    = 'internet'

export async function initTransport({ keyPair, topic, onConn, mode = 'internet' }) {
  _onConn = onConn
  _mode   = mode

  if (mode !== 'lan') {
    bt = new BluetoothSwarm({ keyPair, topic, online: false })
    bt.on('connection', (conn) => _onConn(conn, 'ble'))
  }

  if (mode === 'internet') {
    sw = new Hyperswarm({ keyPair })
    sw.join(topic)
    sw.on('connection', (conn, info) => {
      console.error(ts(), '[transport] internet peer connected, remote:', info?.remotePublicKey?.toString('hex').slice(0, 8), 'peers:', sw.connections.size)
      conn.on('error', (e) => console.error(ts(), '[transport] conn error:', e.message))
      conn.on('close', () => console.error(ts(), '[transport] conn closed, peers now:', sw.connections.size))
      _onConn(conn, 'internet')
    })
    sw.on('error', (e) => console.error(ts(), '[transport] swarm error:', e.message))
    console.error(ts(), '[transport] mode: internet (DHT)')

  } else if (mode === 'lan') {
    console.error(ts(), '[transport] mode: lan (UDP broadcast + bare-tcp)')
    await startLan({
      topic,
      onConn: (conn, isInitiator) => {
        console.error(ts(), '[transport] lan conn handed to roomApi')
        _onConn(conn, isInitiator)
      }
    })

  } else {
    console.error(ts(), '[transport] mode: ble only')
  }
}

export async function start() {
  if (bt?.supported) await bt.start()
}

export function setOnline(online) {
  bt?.setOnline(online)
}

export async function suspend() {
  await bt?.suspend()
  await sw?.destroy()
  sw = null
}

export async function resume({ keyPair, topic }) {
  await bt?.resume()
  if (!sw && _mode === 'internet') {
    sw = new Hyperswarm({ keyPair })
    sw.join(topic)
    sw.on('connection', (conn) => _onConn(conn, 'internet'))
  }
}

export async function destroy() {
  await bt?.destroy()
  await sw?.destroy()
  if (_mode === 'lan') await destroyLan()
  bt = null
  sw = null
}

export function status() {
  return {
    mode: _mode,
    ble: bt ? { state: bt.state, peers: bt.peers.size, supported: bt.supported } : null,
    hyperswarm: sw ? { peers: sw.connections.size } : (_mode === 'lan' ? { peers: lanPeerCount() } : null)
  }
}
