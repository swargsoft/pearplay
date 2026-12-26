const bridge = window.bridge
const dec = new TextDecoder()
const WORKER = '/workers/main.js'

let msgId = 0
let ntpOffset = 0
let ntpSynced = false
let peerReady = false    // host: has at least one peer signalled ready
let currentTopic = null
let queue = []
let blobOrigin = null
let currentAudioKey = null
let isHost = false
let _peerReadySent = false   // joiner: have we sent peer-ready yet

const libraryMap = new Map()   // name -> url
const bufferMap = new Map()    // url -> AudioBuffer

// ─── Web Audio ────────────────────────────────────────────────────────────────

const audioCtx = new AudioContext()
const masterGain = audioCtx.createGain()
masterGain.connect(audioCtx.destination)

let sourceNode = null          // current AudioBufferSourceNode
let playbackStartCtxTime = 0   // audioCtx.currentTime when playback started
let playbackOffset = 0         // track position (seconds) at that start

// Convert a delayMs (from NTP-corrected wall clock) to audioCtx schedule time.
// Uses getOutputTimestamp() to bridge performance.now() → audioCtx.currentTime,
// correcting for drift between system clock and audio hardware clock.
function delayMsToAudioTime(delayMs) {
  const ts = audioCtx.getOutputTimestamp()
  if (ts.contextTime && ts.performanceTime) {
    return ts.contextTime + (performance.now() + delayMs - ts.performanceTime) / 1000
  }
  // fallback if getOutputTimestamp not available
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
  let offset = 0
  for (const chunk of chunks) { ab.set(chunk, offset); offset += chunk.byteLength }
  const buf = await audioCtx.decodeAudioData(ab.buffer)
  bufferMap.set(url, buf)
  return buf
}

function startSource(buffer, audioStartTime, offsetSeconds) {
  // stop previous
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
  const elapsed = audioStopTime - playbackStartCtxTime
  playbackOffset = playbackOffset + elapsed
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
    if (msg.event === 'play') onRemotePlay(msg.audioKey, msg.delayMs, msg.position)
    if (msg.event === 'pause') onRemotePause(msg.delayMs)
    if (msg.event === 'play' || msg.event === 'pause') updatePlayPauseBtn()
    if (msg.event === 'sync') onRemoteSync(msg.audioKey, msg.position, msg.serverTime)
    if (msg.event === 'peer-ready') { peerReady = true; updatePlayPauseBtn() }
    return
  }
  const p = pending.get(msg.id)
  if (!p) return
  pending.delete(msg.id)
  msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result)
})

bridge.onWorkerStderr(WORKER, (data) => console.error('[worker]', dec.decode(data)))
bridge.startWorker(WORKER)

// ─── UI helpers ──────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id)
const setStatus = (t) => { $('status-pill').textContent = t }
const show = (...ids) => ids.forEach(id => $(id).classList.remove('hidden'))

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
  pollStatus()
}

// ─── Room ────────────────────────────────────────────────────────────────────

$('create-btn').onclick = async () => {
  await audioCtx.resume()
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const topic = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
  $('topic-input').value = topic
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
  $('copy-btn').innerHTML = '<i data-lucide="check" class="w-3 h-3 inline"></i> Copied!'
  if (window.lucide) lucide.createIcons({ nodes: [$('copy-btn')] })
  setTimeout(() => {
    $('copy-btn').innerHTML = '<i data-lucide="copy" class="w-3 h-3 inline"></i> Copy'
    if (window.lucide) lucide.createIcons({ nodes: [$('copy-btn')] })
  }, 1500)
}

async function joinRoom(topic) {
  setStatus('Joining…')
  await send('joinRoom', { topic })
  currentTopic = topic
  $('room-topic').textContent = topic
  $('join-card').classList.add('hidden')
  show('room-card', 'upload-card', 'library-card', 'playback-card')
  setStatus('In room')
  if (window.lucide) lucide.createIcons()
  await refreshLibrary()
}

// ─── Audio upload ─────────────────────────────────────────────────────────────

$('file-input').onchange = () => {
  $('upload-btn').disabled = !$('file-input').files.length
}

$('upload-btn').onclick = async () => {
  const file = $('file-input').files[0]
  if (!file) return
  $('upload-status').textContent = 'Storing…'
  $('upload-btn').disabled = true

  const buf = await file.arrayBuffer()
  const { name, url } = await send('addAudioFile', { name: file.name, buf: Array.from(new Uint8Array(buf)) })

  $('upload-status').innerHTML = `<span class="text-emerald-400">✓ Added: ${name}</span>`
  $('upload-btn').disabled = false
  $('file-input').value = ''
  await refreshLibrary()

  await send('appendToQueue', { audioKey: name, name })
  queue.push({ audioKey: name, name, url })
  updatePlayPauseBtn()
  updateQueueBtns()
}

let _buffersReady = false
let _loadingInProgress = false  // guard against double-pause from multiple track-added events

async function refreshLibrary() {
  const { files } = await send('listAudioFiles')
  const list = $('file-list')
  if (!files.length) { list.innerHTML = '<p class="text-xs text-subtle py-2">No files yet — upload an MP3</p>'; return }
  list.innerHTML = files.map(f => `
    <div class="flex items-center gap-3 py-2.5 border-b border-border last:border-0">
      <div id="track-icon-${CSS.escape(f.name)}" data-name="${f.name.replace(/"/g,'&quot;')}" class="w-8 h-8 rounded-lg bg-zinc-800 flex items-center justify-center flex-shrink-0">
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

  // only start loading if not already in progress (track-added fires multiple times)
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
    if (isPlaying) {
      el.innerHTML = `<div class="playing-bars"><span></span><span></span><span></span></div>`
    } else if (isCurrent) {
      el.innerHTML = `<div class="paused-bars"><span></span><span></span><span></span></div>`
    } else {
      el.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4" style="color:#818cf8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`
    }
  })
}

function _checkAndSignalReady() {
  if (_peerReadySent || isHost) return
  if (!ntpSynced || !_buffersReady) return
  _peerReadySent = true
  send('broadcastPeerReady').catch(() => {})
  setStatus('Ready — waiting for host to play')
}

window.addToQueue = async (name, encodedUrl) => {
  const url = decodeURIComponent(encodedUrl)
  await send('appendToQueue', { audioKey: name, name })
  queue.push({ audioKey: name, name, url })
  updatePlayPauseBtn()
  updateQueueBtns()
  setStatus(`Queued: ${name}`)
  loadBuffer(url).catch(() => {})
}

let _networkMode = 'auto'  // 'auto' | 'internet' | 'lan' | 'ble'

function updateModeToggle(activeMode) {
  // activeMode is what transport reports as currently active
  document.querySelectorAll('.mode-btn').forEach(btn => {
    const m = btn.dataset.mode
    btn.classList.remove('active', 'auto')
    if (_networkMode === 'auto') {
      // no manual override — highlight the auto-detected one in indigo
      if (m === activeMode) btn.classList.add('auto')
    } else {
      if (m === _networkMode) btn.classList.add('active')
    }
  })
}

document.querySelectorAll('.mode-btn').forEach(btn => {
  btn.onclick = () => {
    _networkMode = btn.dataset.mode
    send('setNetworkMode', { mode: _networkMode }).catch(() => {})
    updateModeToggle(_networkMode)
  }
})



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

  if (!queue.length)          { set(true,  false, 'play',  'Add a track to play');      return }
  if (!ntpSynced)             { set(true,  true,  'play',  'Syncing NTP…');             return }
  if (isHost && !peerReady)   { set(true,  true,  'play',  'Waiting for peers…');      return }
  sourceNode ? set(false, false, 'pause', 'Playing') : set(false, false, 'play', 'Paused')
  updateLibraryIcons()
}

async function onRemotePlay(audioKey, delayMs, position) {
  const url = libraryMap.get(audioKey)
  if (!url) return
  currentAudioKey = audioKey
  // Capture scheduled audio time BEFORE the async fetch.
  // If fetch takes longer than delayMs, we compensate by advancing the offset.
  const audioStartTime = delayMsToAudioTime(delayMs)
  try {
    const buffer = await loadBuffer(url)
    const now = delayMsToAudioTime(0)  // audioCtx.currentTime equivalent
    const late = Math.max(0, now - audioStartTime)  // seconds we overran
    const offsetSeconds = (position != null ? position : 0) + late
    const scheduleAt = Math.max(audioStartTime, now + 0.010)  // at least 10ms ahead
    startSource(buffer, scheduleAt, offsetSeconds)
    $('now-playing').textContent = audioKey
    $('player-status').textContent = 'Synced playback'
    updatePlayPauseBtn()
    updateLibraryIcons()
  } catch (e) {
    console.error('[play] failed:', e.message)
  }
}

function onRemotePause(delayMs) {
  const audioStopTime = delayMsToAudioTime(delayMs)
  stopSource(audioStopTime)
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
    // pause
    const stopDelayMs = 300
    const audioStopTime = delayMsToAudioTime(stopDelayMs)
    stopSource(audioStopTime)
    $('now-playing').textContent = name
    $('player-status').textContent = 'Paused'
    updatePlayPauseBtn()
    await send('schedulePause', { delayMs: stopDelayMs })
    return
  }

  // play — resume from current position
  currentAudioKey = audioKey
  const position = playbackOffset  // resume from where we stopped
  const playDelayMs = 2000
  try {
    const buffer = await loadBuffer(url)
    const audioStartTime = delayMsToAudioTime(playDelayMs)
    startSource(buffer, audioStartTime, position)
    $('now-playing').textContent = name
    $('player-status').textContent = 'Synced playback'
    updatePlayPauseBtn()
  } catch (e) {
    console.error('[play] failed:', e.message)
  }
  await send('schedulePlay', { audioKey, delayMs: playDelayMs, position })
}

// prev / next — cycle through queue and restart playback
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
    const audioStartTime = delayMsToAudioTime(playDelayMs)
    startSource(buffer, audioStartTime, 0)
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

// shuffle
$('shuffle-btn').onclick = () => {
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [queue[i], queue[j]] = [queue[j], queue[i]]
  }
  setStatus('Queue shuffled')
  updateQueueBtns()
}

// play all — load all library files into queue
$('play-all-btn').onclick = async () => {
  queue = []
  for (const [name, url] of libraryMap) {
    await send('appendToQueue', { audioKey: name, name })
    queue.push({ audioKey: name, name, url })
  }
  updatePlayPauseBtn()
  updateQueueBtns()
  setStatus('All tracks queued')
}

// ─── Sync heartbeat (host only) ──────────────────────────────────────────────

setInterval(() => {
  if (!isHost || !sourceNode || !currentAudioKey) return
  send('broadcastSync', { audioKey: currentAudioKey, position: getCurrentPosition() }).catch(() => {})
}, 2000)

// ─── Remote sync (joiner only) ────────────────────────────────────────────────
// Use playback rate nudge — never seek (seeking causes 5000ms RTT spikes)

function onRemoteSync(audioKey, hostPosition, serverTime) {
  if (isHost || !sourceNode || audioKey !== currentAudioKey) return
  const { offset } = { offset: ntpOffset }  // use latest polled offset
  const elapsed = (Date.now() + offset - serverTime) / 1000  // seconds since host stamped
  const expectedPosition = hostPosition + elapsed
  const drift = getCurrentPosition() - expectedPosition  // positive = we're ahead
  // nudge rate: ±4% for up to 500ms drift, clamp beyond
  const nudge = Math.max(-0.04, Math.min(0.04, -drift * 0.1))
  if (Math.abs(drift) < 0.020) {
    sourceNode.playbackRate.value = 1.0  // within 20ms — no nudge needed
  } else {
    sourceNode.playbackRate.value = 1.0 + nudge
  }
}

// ─── Progress bar + time ──────────────────────────────────────────────────────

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
      $('sw-peers').textContent = ts.hyperswarm?.peers ?? 0

      if (ts.ble) {
        const dot = $('ble-dot')
        dot.className = ts.ble.state === 'on'
          ? 'w-2 h-2 rounded-full bg-emerald-500'
          : 'w-2 h-2 rounded-full bg-amber-500'
      }

      // show hyperswarm mode badge + update toggle
      const activeMode = ts.hyperswarm?.mode ?? (ts.ble?.state === 'on' ? 'ble' : 'lan')
      const modeEl = $('sw-mode')
      if (modeEl && ts.hyperswarm) {
        modeEl.textContent = ts.hyperswarm.mode === 'internet' ? 'DHT' : 'LAN'
        modeEl.className = ts.hyperswarm.mode === 'internet'
          ? 'text-[10px] text-emerald-400'
          : 'text-[10px] text-amber-400'
      }
      updateModeToggle(activeMode)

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
      // joiner: re-check in case NTP just synced after buffers were already loaded
      if (!isHost) _checkAndSignalReady()
    } catch {}
  }, 2000)
}
