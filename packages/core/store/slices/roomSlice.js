import { createSlice } from '@reduxjs/toolkit'

const roomSlice = createSlice({
  name: 'room',
  initialState: {
    topic: null,
    peers: [],
    queue: [],           // [{ audioKey, name }]
    files: [],           // [{ key, name, size }] — files in hyperdrive
    playback: { playing: false, audioKey: null, scheduledAt: null },
    transportStatus: { ble: null, hyperswarm: null }
  },
  reducers: {
    setTopic: (state, { payload }) => { state.topic = payload },
    peerAdded: (state, { payload }) => { state.peers.push(payload) },
    peerRemoved: (state, { payload }) => { state.peers = state.peers.filter(p => p.id !== payload) },
    queueUpdated: (state, { payload }) => { state.queue = payload },
    filesUpdated: (state, { payload }) => { state.files = payload },
    playbackUpdated: (state, { payload }) => { state.playback = { ...state.playback, ...payload } },
    transportStatusUpdated: (state, { payload }) => { state.transportStatus = payload }
  }
})

export const { setTopic, peerAdded, peerRemoved, queueUpdated, filesUpdated, playbackUpdated, transportStatusUpdated } = roomSlice.actions
export default roomSlice.reducer
