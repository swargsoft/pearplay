import Hyperswarm from 'hyperswarm'
import BluetoothSwarm from 'ble-swarm'

let bt = null
let sw = null
let _onConn = null

export function initTransport({ keyPair, topic, onConn }) {
  _onConn = onConn

  bt = new BluetoothSwarm({ keyPair, topic, online: false })
  bt.on('connection', (conn) => _onConn(conn, 'ble'))

  sw = new Hyperswarm({ keyPair })
  sw.join(topic)
  sw.on('connection', (conn) => _onConn(conn, 'hyperswarm'))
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
  if (!sw) {
    sw = new Hyperswarm({ keyPair })
    sw.join(topic)
    sw.on('connection', (conn) => _onConn(conn, 'hyperswarm'))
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
    ble: bt ? { state: bt.state, peers: bt.peers.size, supported: bt.supported } : null,
    hyperswarm: sw ? { peers: sw.connections.size } : null
  }
}
