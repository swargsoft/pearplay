const { app, BrowserWindow, ipcMain } = require('electron')
const os = require('os')
const path = require('path')
const fs = require('fs')
const PearRuntime = require('pear-runtime')
const FramedStream = require('framed-stream')
const { isMac, isLinux } = require('which-runtime')
const { command, flag } = require('paparam')
const pkg = require('../package.json')

const { name, productName, version, upgrade } = pkg
// In dev the menubar/dock otherwise show "Electron"; packaged builds already use productName.
app.setName(productName)
app.setAboutPanelOptions({
  applicationName: productName,
  applicationVersion: version,
  copyright: 'Crafted by SwargSoft'
})
const mainWorker = '/workers/main.js'
const workers = new Map()

const cmd = command(productName,
  flag('--storage <dir>', 'custom storage path'),
  flag('--no-updates', 'disable OTA updates')
)
cmd.parse(app.isPackaged ? process.argv.slice(1) : process.argv.slice(2))

const pearStore = cmd.flags.storage
const updates = cmd.flags.updates
if (pearStore) app.setPath('userData', pearStore)

ipcMain.on('pkg', (evt) => { evt.returnValue = pkg })

function getDir() {
  if (pearStore) return pearStore
  if (app.isPackaged) {
    return isMac
      ? path.join(os.homedir(), 'Library', 'Application Support', productName)
      : path.join(os.homedir(), '.config', productName)
  }
  return path.join(os.tmpdir(), 'pearplay-dev')
}

function sendToAll(channel, data) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, data)
  }
}

// ─── File logging (works for installed builds launched from Finder/Dock) ─────

const logDir = path.join(getDir(), 'logs')
const logFile = path.join(logDir, 'pearplay.log')
try {
  fs.mkdirSync(logDir, { recursive: true })
  // Simple rotation: keep one previous log up to ~5 MB
  if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5 * 1024 * 1024) {
    fs.renameSync(logFile, path.join(logDir, 'pearplay.old.log'))
  }
} catch {}

function appendLog(scope, args) {
  const text = args.map((a) => {
    if (typeof a === 'string') return a
    if (a instanceof Error) return a.stack || a.message
    try { return JSON.stringify(a) } catch { return String(a) }
  }).join(' ')
  try {
    fs.appendFileSync(logFile, `${new Date().toISOString()} [${scope}] ${text}\n`)
  } catch {}
}

// Mirror console output to the log file
for (const level of ['log', 'warn', 'error']) {
  const orig = console[level].bind(console)
  console[level] = (...args) => {
    orig(...args)
    appendLog(level === 'log' ? 'main' : level, args)
  }
}

ipcMain.on('renderer-log', (_, level, message) => {
  appendLog(`renderer:${level}`, [message])
})

console.log(`[main] ${productName} v${version} starting (packaged=${app.isPackaged}, platform=${process.platform}, arch=${process.arch})`)
console.log(`[main] logs: ${logFile}`)
console.log(`[main] storage: ${getDir()}`)

function getWorker(specifier) {
  if (workers.has(specifier)) return workers.get(specifier)

  console.error('[electron] spawning worker:', specifier)
  const worker = PearRuntime.run(require.resolve('..' + specifier), [
    false,        // no OTA updates in dev
    version,
    upgrade,
    productName + '.app',
    getDir(),
    null
  ])

  const pipe = new FramedStream(worker)

  ipcMain.handle('pear:worker:writeIPC:' + specifier, (_, data) => pipe.write(data))
  pipe.on('data', (data) => sendToAll('pear:worker:ipc:' + specifier, data))
  worker.stdout.on('data', (data) => {
    process.stdout.write(data)
    appendLog('worker:stdout', [data.toString().trimEnd()])
    sendToAll('pear:worker:stdout:' + specifier, data)
  })
  worker.stderr.on('data', (data) => {
    process.stderr.write(data)
    appendLog('worker', [data.toString().trimEnd()])
    sendToAll('pear:worker:stderr:' + specifier, data)
  })
  worker.once('error', (err) => console.error('[electron] worker error:', err))
  worker.once('exit', (code) => {
    console.error('[electron] worker exited with code', code)
    ipcMain.removeHandler('pear:worker:writeIPC:' + specifier)
    sendToAll('pear:worker:exit:' + specifier, code)
    workers.delete(specifier)
  })
  app.on('before-quit', () => pipe.destroy())
  workers.set(specifier, pipe)
  return pipe
}

ipcMain.handle('pear:startWorker', (_, specifier) => { getWorker(specifier); return true })

app.whenReady().then(async () => {
  // ── macOS firewall: allow the bare sidecar binary to accept connections ──
  // bare-sidecar spawns the worker process that does all TCP/UDP networking.
  // Without this, macOS silently blocks LAN connections in packaged builds.
  if (process.platform === 'darwin' && app.isPackaged) {
    try {
      const { execFile } = require('child_process')
      const bareBin = path.join(
        __dirname, '..', 'node_modules', 'bare-sidecar',
        'prebuilds', `darwin-${process.arch}`, 'bare'
      )
      if (fs.existsSync(bareBin)) {
        execFile('/usr/libexec/ApplicationFirewall/socketfilterfw',
          ['--add', bareBin, '--unblockapp', bareBin],
          (err) => { if (err) console.error('[firewall] socketfilterfw error:', err.message) }
        )
        console.log('[firewall] added bare sidecar to firewall allowlist:', bareBin)
      }
    } catch (e) { console.error('[firewall] setup failed:', e.message) }
  }

  const iconPath = path.join(__dirname, '../assets/icon.png')

  // App / dock icon (macOS dock; Windows/Linux taskbar via BrowserWindow icon)
  if (isMac && app.dock) app.dock.setIcon(iconPath)

  // Splash screen with branding
  const splash = new BrowserWindow({
    width: 340,
    height: 400,
    frame: false,
    resizable: false,
    movable: true,
    show: true,
    center: true,
    backgroundColor: '#0c0c0e',
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  splash.loadFile(path.join(__dirname, '../renderer/splash.html'))

  const win = new BrowserWindow({
    width: 1100, height: 750,
    show: false,
    icon: iconPath,
    backgroundColor: '#0c0c0e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  await win.loadFile(path.join(__dirname, '../renderer/index.html'))

  // Keep splash visible briefly so the brand registers, then reveal the app
  const startedAt = Date.now()
  const minSplashMs = 900
  const reveal = () => {
    if (win.isDestroyed()) return
    win.show()
    if (!splash.isDestroyed()) splash.close()
  }
  const remaining = Math.max(0, minSplashMs - (Date.now() - startedAt))
  setTimeout(reveal, remaining)
})

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
