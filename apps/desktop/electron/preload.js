const { contextBridge, ipcRenderer } = require('electron')

const toBuffer = (data) => {
  if (!data) return data
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

contextBridge.exposeInMainWorld('bridge', {
  pkg: () => ipcRenderer.sendSync('pkg'),
  startWorker: (s) => ipcRenderer.invoke('pear:startWorker', s),
  writeWorkerIPC: (s, data) => ipcRenderer.invoke('pear:worker:writeIPC:' + s, data),
  onWorkerIPC: (s, cb) => {
    const wrap = (_, data) => cb(toBuffer(data))
    ipcRenderer.on('pear:worker:ipc:' + s, wrap)
    return () => ipcRenderer.removeListener('pear:worker:ipc:' + s, wrap)
  },
  onWorkerStderr: (s, cb) => {
    const wrap = (_, data) => cb(toBuffer(data))
    ipcRenderer.on('pear:worker:stderr:' + s, wrap)
    return () => ipcRenderer.removeListener('pear:worker:stderr:' + s, wrap)
  },
  onWorkerExit: (s, cb) => {
    const wrap = (_, code) => cb(code)
    ipcRenderer.on('pear:worker:exit:' + s, wrap)
    return () => ipcRenderer.removeListener('pear:worker:exit:' + s, wrap)
  },
  log: (level, message) => ipcRenderer.send('renderer-log', level, message)
})
