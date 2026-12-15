import { describe, expect, it } from 'vitest'
import { ensureCircuits, presetOf } from './circuits'
import { PARAM_SET } from '../config'

// No mocks: the build's own network decides (testnet unless `VITE_NETWORK` says otherwise), as it does in the app.
describe('ensureCircuits through the default PARAM_SET', () => {
  it('has circuits for the network it runs on', () => {
    expect(presetOf(PARAM_SET)).toBeDefined()
  })

  it('rejects a poll of the other known parameter set before loading any circuit', async () => {
    const other = [3, 4].find((set) => set !== PARAM_SET)!
    await expect(ensureCircuits(other)).rejects.toThrow(new RegExp(`parameter set ${other}.*runs set ${PARAM_SET}`))
  })
})
