import { configureStore } from '@reduxjs/toolkit'
import roomReducer from './slices/roomSlice.js'
import syncReducer from './slices/syncSlice.js'

export const store = configureStore({
  reducer: { room: roomReducer, sync: syncReducer }
})
