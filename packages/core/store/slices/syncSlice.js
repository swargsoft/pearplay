import { createSlice } from '@reduxjs/toolkit'

const syncSlice = createSlice({
  name: 'sync',
  initialState: { synced: false, offset: 0, samples: 0 },
  reducers: {
    ntpUpdated: (state, { payload }) => {
      state.synced = payload.synced
      state.offset = payload.offset
      state.samples = payload.samples
    }
  }
})

export const { ntpUpdated } = syncSlice.actions
export default syncSlice.reducer
