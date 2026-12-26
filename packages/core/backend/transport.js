import Hyperswarm from 'hyperswarm'
import BluetoothSwarm from 'ble-swarm'

const ts = () => { const d = new Date(); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}.${d.getMilliseconds().toString().padStart(3,'0')}` }

let bt = null
let sw = null
let _onConn = null
let _mode = 'internet'

export function initTransport({ keyPair, topic, onConn, mode = 'internet' }) {
  _onConn = onConn
  _mode = mode

  bt = new BluetoothSwarm({ keyPair, topic, online: false })
  bt.on('connection', (conn) => _onConn(conn, 'ble'))

  if (mode === 'internet' || mode === 'lan') {
    const bootstrap = mode === 'lan' ? [] : undefined
    sw = new Hyperswarm({ keyPair, bootstrap })
    console.error(ts(), '[transport] hyperswarm created, mode:', mode, mode === 'lan' ? '(bootstrap:[] mDNS only)' : '(DHT)')

    sw.on('connection', (conn, info) => {
      console.error(ts(), '[transport] peer connected via', mode,
        '| remote:', info?.remotePublicKey?.toString('hex').slice(0, 8),
        '| total peers:', sw.connections.size)
      conn.on('error', (e) => console.error(ts(), '[transport] conn error:', e.message))
      conn.on('close', () => console.error(ts(), '[transport] conn closed, peers now:', sw.connections.size))
      _onConn(conn, mode)
    })

    sw.on('error', (e) => console.error(ts(), '[transport] swarm error:', e.message))

    const discovery = sw.join(topic)
    console.error(ts(), '[transport] joined topic:', topic.toString('hex').slice(0, 16) + '…')

    discovery.flushed().then(() => {
      console.error(ts(), '[transport] discovery flushed — mDNS announced, peers on LAN should find us now')
    }).catch(e => console.error(ts(), '[transport] discovery flush error:', e.message))

    sw.flush().then(() => {
      console.error(ts(), '[transport] swarm flush done — initial peer lookup complete, connections:', sw.connections.size)
    }).catch(e => console.error(ts(), '[transport] swarm flush error:', e.message))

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
  if (!sw && _mode !== 'ble') {
    const bootstrap = _mode === 'lan' ? [] : undefined
    sw = new Hyperswarm({ keyPair, bootstrap })
    sw.join(topic)
    sw.on('connection', (conn) => _onConn(conn, _mode))
  }
}

export async function destroy() {
  await bt?.destroy()
  await sw?.destroy()
  bt = null
  sw = null
}

export function status() {
  return {
    mode: _mode,
    ble: bt ? { state: bt.state, peers: bt.peers.size, supported: bt.supported } : null,
    hyperswarm: sw ? { peers: sw.connections.size } : null
  }
}
