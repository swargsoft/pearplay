const bridge = window.bridge
const dec = new TextDecoder()
const WORKER = '/workers/main.js'

let msgId = 0
let ntpOffset = 0
let ntpSynced = false
let currentTopic = null
let queue = []
let blobOrigin = null
let currentAudioKey = null
let audioEl = document.getElementById('audio-el')
const libraryMap = new Map()  // name -> url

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
    if (msg.event === 'sync') onRemoteSync(msg)
    if (msg.event === 'play' || msg.event === 'pause') updatePlayPauseBtn()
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
const setStatus = (t) => { $('status').textContent = t }
const show = (...ids) => ids.forEach(id => $(id).style.display = 'block')

function onWorkerReady(origin) {
  blobOrigin = origin
  setStatus('Ready')
  $('join-btn').disabled = false
  $('create-btn').disabled = false
  pollStatus()
}

// ─── Room ────────────────────────────────────────────────────────────────────

$('create-btn').onclick = async () => {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const topic = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
  $('topic-input').value = topic
  isHost = true
  await joinRoom(topic)
}

$('join-btn').onclick = async () => {
  const topic = $('topic-input').value.trim()
  if (topic) await joinRoom(topic)
}

$('copy-btn').onclick = () => {
  navigator.clipboard.writeText(currentTopic)
  $('copy-btn').textContent = 'Copied!'
  setTimeout(() => { $('copy-btn').textContent = 'Copy' }, 1500)
}

async function joinRoom(topic) {
  setStatus('Joining room…')
  await send('joinRoom', { topic })
  currentTopic = topic
  $('room-topic').textContent = topic
  $('join-card').style.display = 'none'
  show('room-card', 'upload-card', 'library-card', 'playback-card')
  setStatus('In room')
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

  $('upload-status').textContent = `✓ Added: ${name}`
  $('upload-btn').disabled = false
  $('file-input').value = ''
  await refreshLibrary()

  await send('appendToQueue', { audioKey: name, name })
  queue.push({ audioKey: name, name, url })
  updatePlayPauseBtn()
}

async function refreshLibrary() {
  const { files } = await send('listAudioFiles')
  const list = $('file-list')
  files.forEach(f => libraryMap.set(f.name, f.url))
  if (!files.length) { list.innerHTML = '<div style="color:#555;font-size:.85rem">No files yet — upload an MP3</div>'; return }
  list.innerHTML = files.map(f => `
    <div class="track">
      <span class="track-name">🎵 ${f.name}</span>
      <span class="track-size">${(f.size / 1024).toFixed(1)} KB</span>
      <button class="sec" style="padding:4px 10px;font-size:.75rem" onclick="addToQueue('${f.name}','${encodeURIComponent(f.url)}')">+ Queue</button>
      <button class="sec" style="padding:4px 10px;font-size:.75rem" onclick="playNow('${f.name}','${encodeURIComponent(f.url)}')">▶</button>
    </div>
  `).join('')
}

window.addToQueue = async (name, encodedUrl) => {
  const url = decodeURIComponent(encodedUrl)
  await send('appendToQueue', { audioKey: name, name })
  queue.push({ audioKey: name, name, url })
  updatePlayPauseBtn()
  setStatus(`Queued: ${name}`)
}

// ─── Playback ─────────────────────────────────────────────────────────────────

function updatePlayPauseBtn() {
  const btn = $('playpause-btn')
  if (!ntpSynced) {
    btn.disabled = true
    btn.textContent = '⏳ Syncing…'
    return
  }
  if (!queue.length) {
    btn.disabled = true
    btn.textContent = '▶ Play'
    return
  }
  btn.disabled = false
  btn.textContent = audioEl.paused ? '▶ Play' : '⏸ Pause'
}

window.playNow = (name, encodedUrl) => {
  const url = decodeURIComponent(encodedUrl)
  currentAudioKey = name
  audioEl.src = url
  audioEl.play()
  $('now-playing').textContent = '▶ ' + name
  updatePlayPauseBtn()
}

function onRemotePlay(audioKey, delayMs, position) {
  const url = libraryMap.get(audioKey)
  if (!url) return
  if (currentAudioKey !== audioKey) {
    currentAudioKey = audioKey
    audioEl.src = url
  }
  // seek to host's position so resume starts from the same spot
  if (position != null) audioEl.currentTime = position
  setTimeout(() => {
    audioEl.playbackRate = 1.0
    audioEl.play()
    $('now-playing').textContent = '▶ ' + audioKey
    updatePlayPauseBtn()
  }, delayMs)
}

function onRemotePause(delayMs) {
  setTimeout(() => {
    audioEl.pause()
    $('now-playing').textContent = '⏸ ' + (currentAudioKey || 'Paused')
    updatePlayPauseBtn()
  }, delayMs)
}

$('playpause-btn').onclick = async () => {
  if (!queue.length) return
  const { audioKey, name, url } = queue[0]

  if (!audioEl.paused) {
    // pause
    const serverTimeToExecute = Date.now() + 300
    setTimeout(() => { audioEl.pause(); $('now-playing').textContent = '⏸ ' + name; updatePlayPauseBtn() }, 300)
    await send('schedulePause', { delayMs: 300 })
    return
  }

  // play — only reset src if track changed
  if (currentAudioKey !== audioKey) {
    currentAudioKey = audioKey
    audioEl.src = url
  }
  const position = audioEl.currentTime
  setTimeout(() => { audioEl.playbackRate = 1.0; audioEl.play(); $('now-playing').textContent = '▶ ' + name; updatePlayPauseBtn() }, 2000)
  await send('schedulePlay', { audioKey, delayMs: 2000, position })
}

audioEl.ontimeupdate = () => {
  if (!audioEl.duration) return
  $('progress-bar').style.width = (audioEl.currentTime / audioEl.duration * 100) + '%'
}
audioEl.onplay = () => updatePlayPauseBtn()
audioEl.onpause = () => updatePlayPauseBtn()
audioEl.onended = () => { $('now-playing').textContent = 'Nothing playing'; updatePlayPauseBtn() }

// ─── Sync heartbeat ───────────────────────────────────────────────────────────────

let isHost = false

setInterval(() => {
  if (!isHost || audioEl.paused || !currentAudioKey) return
  send('broadcastSync', { audioKey: currentAudioKey, position: audioEl.currentTime }).catch(() => {})
}, 2000)

async function onRemoteSync({ audioKey, position, serverTime }) {
  if (isHost) return
  if (audioEl.paused || currentAudioKey !== audioKey) return
  const { rate } = await send('handleSync', {
    audioKey, position, serverTime, currentPosition: audioEl.currentTime
  })
  if (rate != null) audioEl.playbackRate = rate
}

// ─── Status polling ───────────────────────────────────────────────────────────

async function pollStatus() {
  setInterval(async () => {
    if (!currentTopic) return
    try {
      const [ts, ntp] = await Promise.all([send('getTransportStatus'), send('getNtpState')])

      if (ts.ble) {
        $('ble-state').textContent = ts.ble.state
        $('ble-peers').textContent = ts.ble.peers
        $('ble-badge').innerHTML = ts.ble.state === 'on'
          ? '<span class="badge green">on</span>'
          : '<span class="badge yellow">' + ts.ble.state + '</span>'
      }
      $('sw-peers').textContent = ts.hyperswarm?.peers ?? 0

      ntpOffset = ntp.offset
      ntpSynced = ntp.synced
      $('ntp-status').textContent = ntp.synced
        ? `✓ ${ntp.offset.toFixed(1)}ms`
        : `syncing ${ntp.samples}/16`

      updatePlayPauseBtn()
    } catch {}
  }, 2000)
}
