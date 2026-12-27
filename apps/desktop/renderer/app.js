const bridge = window.bridge
const dec = new TextDecoder()
const WORKER = '/workers/main.js'

// ─── Logging to disk (via preload → main) ────────────────────────────────────
const logToFile = (level, ...args) => {
  try { bridge.log(level, args.map(a => (a instanceof Error ? (a.stack || a.message) : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')) } catch {}
}
const _consoleError = console.error.bind(console)
const _consoleWarn = console.warn.bind(console)
console.error = (...args) => { _consoleError(...args); logToFile('error', ...args) }
console.warn = (...args) => { _consoleWarn(...args); logToFile('warn', ...args) }
window.addEventListener('error', (e) => logToFile('error', 'Uncaught:', e.message, e.filename + ':' + e.lineno))
window.addEventListener('unhandledrejection', (e) => logToFile('error', 'Unhandled rejection:', e.reason))

let msgId = 0
let ntpOffset = 0
let ntpSynced = false
let peerReady = false
let currentTopic = null
let queue = []
let blobOrigin = null
let currentAudioKey = null
let isHost = false
let _peerReadySent = false
let selectedMode = null

const libraryMap = new Map()
const bufferMap  = new Map()

// ─── Web Audio ────────────────────────────────────────────────────────────────

const audioCtx   = new AudioContext()
const masterGain = audioCtx.createGain()
masterGain.connect(audioCtx.destination)

let sourceNode           = null
let playbackStartCtxTime = 0
let playbackOffset       = 0

function delayMsToAudioTime(delayMs) {
  const ts = audioCtx.getOutputTimestamp()
  if (ts.contextTime && ts.performanceTime) {
    return ts.contextTime + (performance.now() + delayMs - ts.performanceTime) / 1000
  }
  return audioCtx.currentTime + delayMs / 1000
}

function getCurrentPosition() {
  if (!sourceNode || audioCtx.state !== 'running') return playbackOffset
  return playbackOffset + (audioCtx.currentTime - playbackStartCtxTime)
}

async function loadBuffer(url, onProgress) {
  if (bufferMap.has(url)) return bufferMap.get(url)
  const res = await fetch(url)
  const total = parseInt(res.headers.get('content-length') || '0')
  let received = 0
  const reader = res.body.getReader()
  const chunks = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    received += value.byteLength
    if (onProgress && total) onProgress(received, total)
  }
  const ab = new Uint8Array(received)
  let off = 0
  for (const chunk of chunks) { ab.set(chunk, off); off += chunk.byteLength }
  const buf = await audioCtx.decodeAudioData(ab.buffer)
  bufferMap.set(url, buf)
  return buf
}

function startSource(buffer, audioStartTime, offsetSeconds) {
  if (sourceNode) {
    try { sourceNode.onended = null; sourceNode.stop(); sourceNode.disconnect() } catch {}
  }
  const src = audioCtx.createBufferSource()
  src.buffer = buffer
  src.connect(masterGain)
  src.start(audioStartTime, offsetSeconds)
  sourceNode = src
  playbackStartCtxTime = audioStartTime
  playbackOffset = offsetSeconds
  src.onended = () => {
    if (sourceNode === src) {
      sourceNode = null
      $('now-playing').textContent = 'Nothing playing'
      $('player-status').textContent = '—'
      $('progress-bar').style.width = '0%'
      $('pos-current').textContent = '0:00'
      updatePlayPauseBtn()
    }
  }
}

function stopSource(audioStopTime) {
  if (!sourceNode) return
  playbackOffset = playbackOffset + (audioStopTime - playbackStartCtxTime)
  try { sourceNode.stop(audioStopTime) } catch {}
  sourceNode = null
}

// ─── RPC ─────────────────────────────────────────────────────────────────────

const pending = new Map()

function send(cmd, payload = {}) {
  const id = String(++msgId)
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    bridge.writeWorkerIPC(WORKER, JSON.stringify({ id, cmd, payload }))
  })
}

bridge.onWorkerIPC(WORKER, (data) => {
  const msg = JSON.parse(dec.decode(data))
  if (!msg.id) {
    if (msg.event === 'worker-ready') onWorkerReady(msg.blobOrigin)
    if (msg.event === 'worker-error') setStatus('Worker error: ' + msg.error)
    if (msg.event === 'track-added') { setStatus('New track: ' + (msg.name || '')); refreshLibrary() }
    if (msg.event === 'play')  onRemotePlay(msg.audioKey, msg.delayMs, msg.position)
    if (msg.event === 'pause') onRemotePause(msg.delayMs)
    if (msg.event === 'play' || msg.event === 'pause') updatePlayPauseBtn()
    if (msg.event === 'sync')  onRemoteSync(msg.audioKey, msg.position, msg.serverTime)
    if (msg.event === 'peer-ready') { peerReady = true; updatePlayPauseBtn() }
    return
  }
  const p = pending.get(msg.id)
  if (!p) return
  pending.delete(msg.id)
  msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result)
})

// Worker stderr is already written to the log file by the main process — only echo it here
bridge.onWorkerStderr(WORKER, (data) => _consoleError('[worker]', dec.decode(data)))
bridge.startWorker(WORKER)

// ─── UI helpers ──────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id)
const setStatus = (t) => { $('status-pill').textContent = t }

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00'
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

function onWorkerReady(origin) {
  blobOrigin = origin
  setStatus('Ready')
  $('join-btn').disabled = false
  $('create-btn').disabled = false
  $('scan-btn').disabled = false
  $('lan-start-btn').disabled = false
  pollStatus()
}

// ─── Welcome screen — mode selection ─────────────────────────────────────────

document.querySelectorAll('.mode-card').forEach(card => {
  card.onclick = () => {
    const firstPick = selectedMode === null
    selectedMode = card.dataset.mode
    document.querySelectorAll('.mode-card').forEach(c => {
      c.classList.remove('selected')
      $('check-' + c.dataset.mode).classList.add('opacity-0')
    })
    card.classList.add('selected')
    $('check-' + selectedMode).classList.remove('opacity-0')
    if (firstPick) $('room-actions').classList.remove('hidden')
    const modeLabel = { internet: 'Internet', lan: 'LAN / Hotspot', ble: 'Bluetooth (BLE)' }[selectedMode]
    $('header-subtitle').textContent = modeLabel
    // show the right action panel
    if (selectedMode === 'lan') {
      $('room-actions-topic').classList.add('hidden')
      $('room-actions-lan').classList.remove('hidden')
    } else {
      $('room-actions-topic').classList.remove('hidden')
      $('room-actions-lan').classList.add('hidden')
    }
  }
})

// ─── Room ─────────────────────────────────────────────────────────────────────

// LAN: fixed well-known topic — 64 hex chars (32 bytes)
const LAN_TOPIC = 'pearplay1an000000000000000000000000000000000000000000000000000000'

$('lan-start-btn').onclick = async () => {
  await audioCtx.resume()
  isHost = true
  peerReady = true  // LAN: no host/joiner distinction, skip peer-ready gate
  await joinRoom(LAN_TOPIC)
}

$('create-btn').onclick = async () => {
  await audioCtx.resume()
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const topic = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
  isHost = true
  await joinRoom(topic)
}

$('join-btn').onclick = async () => {
  await audioCtx.resume()
  const topic = $('topic-input').value.trim()
  if (topic) await joinRoom(topic)
}

$('copy-btn').onclick = () => {
  navigator.clipboard.writeText(currentTopic)
  const label = $('copy-label')
  const icon = $('copy-btn').querySelector('svg')
  label.textContent = 'Copied!'
  icon.setAttribute('data-lucide', 'check')
  if (window.lucide) lucide.createIcons({ nodes: [$('copy-btn')] })
  setTimeout(() => {
    label.textContent = 'Copy'
    icon.setAttribute('data-lucide', 'copy')
    if (window.lucide) lucide.createIcons({ nodes: [$('copy-btn')] })
  }, 1500)
}

$('qr-btn').onclick = () => {
  $('qr-modal').classList.remove('hidden')
  // QRCode lib loads async — retry until available
  const tryRender = () => {
    if (window.QRCode) {
      QRCode.toCanvas($('qr-canvas'), currentTopic, { width: 220, margin: 2, color: { dark: '#ffffff', light: '#18181b' } }, () => {})
    } else {
      setTimeout(tryRender, 100)
    }
  }
  tryRender()
}

// ─── QR Scanner ──────────────────────────────────────────────────────────────

let _scanStream = null
let _scanRaf = null

function stopScan() {
  if (_scanRaf) { cancelAnimationFrame(_scanRaf); _scanRaf = null }
  if (_scanStream) { _scanStream.getTracks().forEach(t => t.stop()); _scanStream = null }
  $('scan-modal').classList.add('hidden')
}

$('scan-btn').onclick = async () => {
  $('scan-modal').classList.remove('hidden')
  $('scan-status').textContent = 'Starting camera…'
  try {
    _scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
    const video = $('scan-video')
    video.srcObject = _scanStream
    await video.play()
    const canvas = $('scan-canvas')
    const ctx = canvas.getContext('2d')
    $('scan-status').textContent = 'Scanning…'
    const tick = () => {
      if (video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.width = video.videoWidth
        canvas.height = video.videoHeight
        ctx.drawImage(video, 0, 0)
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const code = window.jsQR && jsQR(img.data, img.width, img.height)
        if (code && code.data) {
          stopScan()
          $('topic-input').value = code.data
          $('scan-status').textContent = ''
          joinRoom(code.data)
          return
        }
      }
      _scanRaf = requestAnimationFrame(tick)
    }
    _scanRaf = requestAnimationFrame(tick)
  } catch (e) {
    $('scan-status').textContent = 'Camera error: ' + e.message
  }
}

$('scan-close').onclick = stopScan

async function joinRoom(topic) {
  const mode = selectedMode || 'internet'
  console.log(`[joinRoom] mode=${mode} topic=${String(topic).slice(0, 16)}…`)
  setStatus('Joining…')
  try {
    await send('joinRoom', { topic, mode })
  } catch (e) {
    console.error('[joinRoom] failed:', e)
    setStatus('Error: ' + e.message)
    return
  }
  currentTopic = topic
  $('room-short').textContent = '#' + topic.slice(0, 5).toUpperCase()
  $('welcome-screen').classList.add('hidden')
  $('room-card').classList.remove('hidden')
  $('upload-card') && $('upload-card').classList.add('hidden')
  $('library-card').classList.remove('hidden')
  // show peer indicators based on mode
  const m = selectedMode || 'internet'
  if (m === 'ble') {
    $('peer-ble').classList.remove('hidden'); $('peer-ble').classList.add('flex')
    $('peer-sw').classList.add('hidden')
  } else if (m === 'lan' || m === 'internet') {
    $('peer-sw').classList.remove('hidden'); $('peer-sw').classList.add('flex')
    $('peer-ble').classList.add('hidden')
  }
  setStatus('In room')
  if (window.lucide) lucide.createIcons()
  await refreshLibrary()
}

// ─── Audio upload ─────────────────────────────────────────────────────────────

$('add-music-btn').onclick = () => $('file-input').click()

$('file-input').onchange = async () => {
  const files = Array.from($('file-input').files)
  if (!files.length) return

  const valid = []
  const skipped = []

  for (const file of files) {
    // zero-byte check
    if (file.size === 0) { skipped.push(file.name + ' (empty)'); continue }
    // MP3 magic bytes: ID3 (49 44 33) or MPEG sync (FF FB / FF F3 / FF F2)
    const header = await file.slice(0, 3).arrayBuffer()
    const bytes = new Uint8Array(header)
    const isId3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33
    const isMpeg = bytes[0] === 0xFF && (bytes[1] === 0xFB || bytes[1] === 0xF3 || bytes[1] === 0xF2)
    if (!isId3 && !isMpeg) { skipped.push(file.name + ' (not MP3)'); continue }
    valid.push(file)
  }

  if (skipped.length) {
    $('upload-status').textContent = `Skipped: ${skipped.join(', ')}`
    setTimeout(() => { $('upload-status').textContent = '' }, 4000)
  }
  if (!valid.length) { $('file-input').value = ''; return }

  $('upload-status').textContent = `Uploading ${valid.length} file${valid.length > 1 ? 's' : ''}…`
  for (const file of valid) {
    const buf = await file.arrayBuffer()
    const { name } = await send('addAudioFile', { name: file.name, buf: Array.from(new Uint8Array(buf)) })
    await refreshLibrary()
    await send('appendToQueue', { audioKey: name, name })
    queue.push({ audioKey: name, name, url: libraryMap.get(name) })
  }
  $('upload-status').textContent = ''
  $('file-input').value = ''
  updatePlayPauseBtn()
  updateQueueBtns()
}

let _buffersReady = false
let _loadingInProgress = false

async function refreshLibrary() {
  const { files } = await send('listAudioFiles')
  const list = $('file-list')
  if (!files.length) { list.innerHTML = '<p class="text-xs text-subtle py-2">No files yet — upload an MP3</p>'; $('player-bar').classList.add('hidden'); return }
  $('player-bar').classList.remove('hidden')
  list.innerHTML = files.map(f => `
    <div class="track-row flex items-center gap-3 py-2.5 border-b border-border last:border-0 group" data-name="${f.name.replace(/"/g,'&quot;')}">
      <div id="track-icon-${CSS.escape(f.name)}" data-name="${f.name.replace(/"/g,'&quot;')}" class="w-8 h-8 rounded-lg bg-zinc-800 flex items-center justify-center flex-shrink-0 cursor-pointer relative">
        <svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4" style="color:#818cf8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
      </div>
      <div class="flex-1 min-w-0">
        <div class="text-sm font-medium truncate">${f.name}</div>
        <div class="flex items-center gap-2 mt-0.5">
          <span class="text-xs text-subtle">${(f.size/1024).toFixed(0)} KB</span>
          <span id="dl-${CSS.escape(f.name)}" class="text-xs" style="color:#f59e0b"></span>
        </div>
        <div id="dlbar-${CSS.escape(f.name)}" class="hidden dl-track"><div class="dl-fill" style="width:0%"></div></div>
      </div>
    </div>
  `).join('')

  // attach click handlers to track icon buttons
  list.querySelectorAll('.track-row').forEach(row => {
    row.querySelector('[id^="track-icon-"]').onclick = () => playOrPauseTrack(row.dataset.name)
  })

  if (!isHost && !_loadingInProgress) {
    const newFiles = files.filter(f => !bufferMap.has(f.url))
    if (newFiles.length > 0) {
      _loadingInProgress = true
      send('pauseNtp').catch(() => {})
      const preloads = newFiles.map(f => {
        libraryMap.set(f.name, f.url)
        return loadBuffer(f.url, (received, total) => {
          const pct = Math.round(received / total * 100)
          const el  = document.getElementById('dl-' + CSS.escape(f.name))
          const bar = document.getElementById('dlbar-' + CSS.escape(f.name))
          if (el) el.textContent = pct < 100 ? `↓ ${pct}%` : ''
          if (bar) {
            bar.classList.toggle('hidden', pct >= 100)
            const fill = bar.querySelector('.dl-fill')
            if (fill) fill.style.width = pct + '%'
          }
        }).catch(() => {})
      })
      Promise.all(preloads).then(() => {
        _loadingInProgress = false
        send('resumeNtp').catch(() => {})
        _buffersReady = true
        _checkAndSignalReady()
      })
    }
  } else {
    files.forEach(f => libraryMap.set(f.name, f.url))
  }
}

function updateLibraryIcons() {
  document.querySelectorAll('[id^="track-icon-"]').forEach(el => {
    const name = el.dataset.name
    const isPlaying = name === currentAudioKey && !!sourceNode
    const isCurrent = name === currentAudioKey && !sourceNode && playbackOffset > 0

    // base state (shown when not hovering)
    let baseHtml
    if (isPlaying) {
      baseHtml = `<div class="playing-bars"><span></span><span></span><span></span></div>`
    } else if (isCurrent) {
      baseHtml = `<div class="paused-bars"><span></span><span></span><span></span></div>`
    } else {
      baseHtml = `<svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4" style="color:#818cf8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`
    }

    // hover overlay — pause if playing, play otherwise
    const hoverIcon = isPlaying
      ? `<svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="14" y="4" width="4" height="16"/><rect x="6" y="4" width="4" height="16"/></svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4 text-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>`

    el.innerHTML = `
      <span class="group-hover:hidden">${baseHtml}</span>
      <span class="hidden group-hover:flex items-center justify-center w-full h-full">${hoverIcon}</span>
    `
  })
}

async function playOrPauseTrack(name) {
  await audioCtx.resume()
  // if this track is already playing — pause it
  if (name === currentAudioKey && sourceNode) {
    const stopDelayMs = 300
    stopSource(delayMsToAudioTime(stopDelayMs))
    $('now-playing').textContent = name
    $('player-status').textContent = 'Paused'
    updatePlayPauseBtn()
    await send('schedulePause', { delayMs: stopDelayMs })
    return
  }
  // find or build queue entry for this track
  const url = libraryMap.get(name)
  if (!url) return
  // move clicked track to front of queue
  const existing = queue.findIndex(t => t.audioKey === name)
  if (existing > 0) { queue.unshift(queue.splice(existing, 1)[0]) }
  else if (existing === -1) { queue.unshift({ audioKey: name, name, url }) }
  // stop current if any
  if (sourceNode) stopSource(delayMsToAudioTime(0))
  playbackOffset = 0
  currentAudioKey = name
  const playDelayMs = 500
  try {
    const buffer = await loadBuffer(url)
    startSource(buffer, delayMsToAudioTime(playDelayMs), 0)
    $('now-playing').textContent = name
    $('player-status').textContent = 'Synced playback'
    updatePlayPauseBtn()
    updateQueueBtns()
  } catch (e) { console.error('[play] failed:', e.message) }
  await send('schedulePlay', { audioKey: name, delayMs: playDelayMs, position: 0 })
}

function _checkAndSignalReady() {
  if (_peerReadySent || isHost) return
  if (!ntpSynced || !_buffersReady) return
  _peerReadySent = true
  send('broadcastPeerReady').catch(() => {})
  setStatus('Ready — waiting for host to play')
}

// ─── Playback ─────────────────────────────────────────────────────────────────

function updatePlayPauseBtn() {
  const btn     = $('playpause-btn')
  const spinner = $('pp-spinner')
  const icon    = $('pp-icon')
  const label   = $('pp-label')

  const set = (disabled, spinning, iconName, text) => {
    btn.disabled = disabled
    spinner.classList.toggle('hidden', !spinning)
    icon.classList.toggle('hidden', spinning)
    if (!spinning && window.lucide) {
      icon.setAttribute('data-lucide', iconName)
      lucide.createIcons({ nodes: [icon] })
    }
    label.textContent = text
  }

  if (!queue.length)        { set(true,  false, 'play', 'Add a track to play');  return }
  if (!ntpSynced)           { set(true,  true,  'play', 'Syncing NTP…');         return }
  if (isHost && !peerReady) { set(true,  true,  'play', 'Waiting for peers…');  return }
  sourceNode ? set(false, false, 'pause', 'Playing') : set(false, false, 'play', 'Paused')
  updateLibraryIcons()
}

async function onRemotePlay(audioKey, delayMs, position) {
  const url = libraryMap.get(audioKey)
  if (!url) return
  currentAudioKey = audioKey
  const audioStartTime = delayMsToAudioTime(delayMs)
  try {
    const buffer = await loadBuffer(url)
    const now = delayMsToAudioTime(0)
    const late = Math.max(0, now - audioStartTime)
    const offsetSeconds = (position != null ? position : 0) + late
    startSource(buffer, Math.max(audioStartTime, now + 0.010), offsetSeconds)
    $('now-playing').textContent = audioKey
    $('player-status').textContent = 'Synced playback'
    updatePlayPauseBtn()
    updateLibraryIcons()
  } catch (e) { console.error('[play] failed:', e.message) }
}

function onRemotePause(delayMs) {
  stopSource(delayMsToAudioTime(delayMs))
  $('now-playing').textContent = currentAudioKey || 'Nothing playing'
  $('player-status').textContent = 'Paused'
  updatePlayPauseBtn()
  updateLibraryIcons()
}

$('playpause-btn').onclick = async () => {
  if (!queue.length) return
  await audioCtx.resume()
  const { audioKey, name, url } = queue[0]

  if (sourceNode) {
    const stopDelayMs = 300
    stopSource(delayMsToAudioTime(stopDelayMs))
    $('now-playing').textContent = name
    $('player-status').textContent = 'Paused'
    updatePlayPauseBtn()
    await send('schedulePause', { delayMs: stopDelayMs })
    return
  }

  currentAudioKey = audioKey
  const position = playbackOffset
  const playDelayMs = 2000
  try {
    const buffer = await loadBuffer(url)
    startSource(buffer, delayMsToAudioTime(playDelayMs), position)
    $('now-playing').textContent = name
    $('player-status').textContent = 'Synced playback'
    updatePlayPauseBtn()
  } catch (e) { console.error('[play] failed:', e.message) }
  await send('schedulePlay', { audioKey, delayMs: playDelayMs, position })
}

async function switchTrack(direction) {
  if (queue.length < 2) return
  const wasPlaying = !!sourceNode
  if (sourceNode) stopSource(delayMsToAudioTime(0))
  playbackOffset = 0
  if (direction === 'next') queue.push(queue.shift())
  else queue.unshift(queue.pop())
  updatePlayPauseBtn()
  updateQueueBtns()
  if (wasPlaying) {
    const { audioKey, name, url } = queue[0]
    currentAudioKey = audioKey
    const playDelayMs = 500
    const buffer = await loadBuffer(url)
    startSource(buffer, delayMsToAudioTime(playDelayMs), 0)
    $('now-playing').textContent = name
    $('player-status').textContent = 'Synced playback'
    updatePlayPauseBtn()
    await send('schedulePlay', { audioKey, delayMs: playDelayMs, position: 0 })
  }
}
$('prev-btn').onclick = () => switchTrack('prev')
$('next-btn').onclick = () => switchTrack('next')

function updateQueueBtns() {
  const has = queue.length > 1
  $('prev-btn').disabled = !has
  $('next-btn').disabled = !has
}

$('shuffle-btn').onclick = async () => {
  if (!queue.length) {
    // build queue from library first
    for (const [name, url] of libraryMap) queue.push({ audioKey: name, name, url })
  }
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [queue[i], queue[j]] = [queue[j], queue[i]]
  }
  setStatus('Queue shuffled')
  updateQueueBtns()
  // auto-start first track
  if (queue.length) await playOrPauseTrack(queue[0].audioKey)
}

$('play-all-btn').onclick = async () => {
  queue = []
  for (const [name, url] of libraryMap) {
    await send('appendToQueue', { audioKey: name, name })
    queue.push({ audioKey: name, name, url })
  }
  updateQueueBtns()
  setStatus('All tracks queued')
  // auto-start first track
  if (queue.length) await playOrPauseTrack(queue[0].audioKey)
}

// ─── Progress bar seek ───────────────────────────────────────────────────────

$('prog-track').onclick = async (e) => {
  if (!currentAudioKey) return
  const url = libraryMap.get(currentAudioKey)
  if (!url) return
  const buf = bufferMap.get(url)
  if (!buf) return
  const rect = e.currentTarget.getBoundingClientRect()
  const fraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
  const seekPos = fraction * buf.duration
  await audioCtx.resume()
  const wasPlaying = !!sourceNode
  if (sourceNode) stopSource(delayMsToAudioTime(0))
  playbackOffset = seekPos
  if (wasPlaying) {
    const playDelayMs = 300
    const buffer = await loadBuffer(url)
    startSource(buffer, delayMsToAudioTime(playDelayMs), seekPos)
    $('player-status').textContent = 'Synced playback'
    updatePlayPauseBtn()
    await send('schedulePlay', { audioKey: currentAudioKey, delayMs: playDelayMs, position: seekPos })
  } else {
    $('progress-bar').style.width = (fraction * 100) + '%'
    $('pos-current').textContent = fmtTime(seekPos)
    updatePlayPauseBtn()
  }
}

// ─── Sync heartbeat (host only) ──────────────────────────────────────────────

setInterval(() => {
  if (!isHost || !sourceNode || !currentAudioKey) return
  send('broadcastSync', { audioKey: currentAudioKey, position: getCurrentPosition() }).catch(() => {})
}, 2000)

// ─── Remote sync (joiner only) ────────────────────────────────────────────────

function onRemoteSync(audioKey, hostPosition, serverTime) {
  if (isHost || !sourceNode || audioKey !== currentAudioKey) return
  const elapsed = (Date.now() + ntpOffset - serverTime) / 1000
  const drift = getCurrentPosition() - (hostPosition + elapsed)
  const nudge = Math.max(-0.04, Math.min(0.04, -drift * 0.1))
  sourceNode.playbackRate.value = Math.abs(drift) < 0.020 ? 1.0 : 1.0 + nudge
}

// ─── Progress bar ─────────────────────────────────────────────────────────────

setInterval(() => {
  if (!sourceNode) return
  const buf = bufferMap.get(libraryMap.get(currentAudioKey))
  if (!buf) return
  const pos = getCurrentPosition()
  const pct = Math.min(1, Math.max(0, pos / buf.duration)) * 100
  $('progress-bar').style.width = pct + '%'
  $('pos-current').textContent = fmtTime(pos)
  $('pos-total').textContent = fmtTime(buf.duration)
}, 250)

// ─── Status polling ───────────────────────────────────────────────────────────

async function pollStatus() {
  setInterval(async () => {
    if (!currentTopic) return
    try {
      const [ts, ntp] = await Promise.all([send('getTransportStatus'), send('getNtpState')])

      $('ble-peers').textContent = ts.ble?.peers ?? 0
      $('sw-peers').textContent  = ts.hyperswarm?.peers ?? 0

      if (ts.ble) {
        $('ble-dot').className = ts.ble.state === 'on'
          ? 'w-2 h-2 rounded-full bg-emerald-500'
          : 'w-2 h-2 rounded-full bg-amber-500'
      }

      ntpOffset = ntp.offset
      ntpSynced = ntp.synced
      const ntpEl = $('ntp-status')
      const dot   = $('sync-dot')
      if (ntp.synced) {
        ntpEl.textContent = `✓ ${ntp.offset.toFixed(1)}ms`
        ntpEl.className = 'text-[11px] font-semibold text-emerald-400'
        dot.className = 'w-2 h-2 rounded-full bg-emerald-500 flex-shrink-0'
      } else {
        ntpEl.textContent = `${ntp.samples}/16`
        ntpEl.className = 'text-[11px] font-semibold text-amber-400'
        dot.className = 'w-2 h-2 rounded-full bg-amber-500 flex-shrink-0 animate-pulse'
      }

      updatePlayPauseBtn()
      if (!isHost) _checkAndSignalReady()
    } catch {}
  }, 2000)
}
