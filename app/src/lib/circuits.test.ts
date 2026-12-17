import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ballotBlocker, currentDevice, presetOf } from './circuits'

const sdk = vi.hoisted(() => {
  const state = { preset: null as string | null, loads: [] as string[], destroyed: 0 }
  return {
    state,
    module: {
      registeredPreset: () => state.preset,
      setCircuits: (bundle: { preset: string }) => {
        state.preset = bundle.preset
      },
      destroyBBApi: () => {
        state.destroyed += 1
      },
    },
  }
})

// The network of the build: `ensureCircuits` refuses polls of any other parameter set, so each test names the one it runs on.
const net = vi.hoisted(() => ({ paramSet: 4 }))
vi.mock('../config', () => ({
  get PARAM_SET() {
    return net.paramSet
  },
}))
vi.mock('./aztec', () => ({ loadCrispSdk: async () => sdk.module }))
vi.mock('@crisp-e3/sdk/insecure-64', () => ({
  loadCircuits: async () => {
    sdk.state.loads.push('insecure-64')
    return { preset: 'insecure-64' }
  },
}))
vi.mock('@crisp-e3/sdk/secure-8192', () => ({
  loadCircuits: async () => {
    sdk.state.loads.push('secure-8192')
    return { preset: 'secure-8192' }
  },
}))

const desktop = { mobile: false }
// The parameter set the build's network runs (`PARAM_SET`): 4 on testnet, 3 on mainnet.
const TESTNET = 4
const MAINNET = 3

describe('the circuits of a parameter set', () => {
  it('maps Interfold paramSet 4 to insecure-64 and 3 to secure-8192', () => {
    expect(presetOf(4)).toBe('insecure-64')
    expect(presetOf(3)).toBe('secure-8192')
    expect(presetOf(0)).toBeUndefined()
    expect(presetOf(5)).toBeUndefined()
  })

  it('refuses a parameter set it has no circuits for', () => {
    expect(ballotBlocker(5, desktop, TESTNET)?.message).toMatch(/parameter set 5.*no circuits/)
    expect(ballotBlocker(0, desktop, TESTNET)?.message).toMatch(/parameter set 0/)
  })

  it('lets insecure-64 prove on any device of the testnet build', () => {
    expect(ballotBlocker(4, desktop, TESTNET)).toBeUndefined()
    expect(ballotBlocker(4, { mobile: true, memoryGb: 2 }, TESTNET)).toBeUndefined()
  })

  it('refuses a poll of another network\'s parameter set, so mainnet never encrypts under insecure-64', () => {
    expect(ballotBlocker(4, desktop, MAINNET)?.message).toMatch(/parameter set 4.*runs set 3/)
    expect(ballotBlocker(3, desktop, TESTNET)?.message).toMatch(/parameter set 3.*runs set 4/)
  })

  it('keeps secure-8192 off phones and off browsers that report too little memory, telling them to use a desktop browser', () => {
    expect(ballotBlocker(3, desktop, MAINNET)).toBeUndefined()
    expect(ballotBlocker(3, { ...desktop, memoryGb: 8 }, MAINNET)).toBeUndefined()
    const phone = ballotBlocker(3, { mobile: true }, MAINNET)
    expect(phone?.message).toMatch(/needs a desktop browser.*phone's or tablet's browser/)
    const small = ballotBlocker(3, { ...desktop, memoryGb: 4 }, MAINNET)
    expect(small?.message).toMatch(/needs a desktop browser.*reports 4 GB.*needs 8 or more/)
    for (const blocker of [phone, small]) {
      expect(blocker).not.toHaveProperty('href')
      expect(blocker?.message).not.toMatch(/app\b/i)
    }
  })
})

// `ensureCircuits` keeps the load in flight at module level; each test starts from a fresh module.
const fresh = async () => {
  vi.resetModules()
  return import('./circuits')
}

describe('ensureCircuits', () => {
  beforeEach(() => {
    sdk.state.preset = null
    sdk.state.loads.length = 0
    sdk.state.destroyed = 0
  })

  it('loads the preset of the poll, once', async () => {
    net.paramSet = 3
    const { ensureCircuits } = await fresh()
    await ensureCircuits(3)
    await ensureCircuits(3)
    expect(sdk.state.loads).toEqual(['secure-8192'])
    expect(sdk.state.preset).toBe('secure-8192')
  })

  it('never proves with the circuits of another preset, even if the network were to change under it', async () => {
    const { ensureCircuits } = await fresh()
    net.paramSet = 4
    await ensureCircuits(4)
    net.paramSet = 3
    await expect(ensureCircuits(3)).rejects.toThrow(/insecure-64 are loaded; reload the page/)
    expect(sdk.state.loads).toEqual(['insecure-64'])
  })

  it('throws for an unknown parameter set before loading anything', async () => {
    net.paramSet = 4
    const { ensureCircuits } = await fresh()
    await expect(ensureCircuits(7)).rejects.toThrow(/parameter set 7/)
    expect(sdk.state.loads).toEqual([])
  })
})

describe('releaseBallotProver', () => {
  beforeEach(() => {
    sdk.state.destroyed = 0
  })

  it('frees the prover of a secure-8192 ballot only', async () => {
    const { releaseBallotProver } = await fresh()
    await releaseBallotProver(4)
    expect(sdk.state.destroyed).toBe(0)
    await releaseBallotProver(3)
    expect(sdk.state.destroyed).toBe(1)
  })
})

describe('currentDevice', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const as = (navigator: object) => {
    vi.stubGlobal('navigator', navigator)
    return currentDevice().mobile
  }

  it('treats any one mobile signal as a phone or tablet', () => {
    expect(as({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 0, userAgentData: { mobile: false } })).toBe(false)
    expect(as({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Tablet)', maxTouchPoints: 5, userAgentData: { mobile: false } })).toBe(true)
    expect(as({ userAgent: 'Mozilla/5.0 (Linux; Android 14)', userAgentData: { mobile: true } })).toBe(true)
    expect(as({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 5 })).toBe(true)
    expect(as({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', maxTouchPoints: 5 })).toBe(true)
  })

  it('catches a phone that asked for the desktop site by its finger-only input', () => {
    const desktopSite = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130', maxTouchPoints: 5, userAgentData: { mobile: false } }
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }))
    expect(as(desktopSite)).toBe(true)
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    expect(as(desktopSite)).toBe(false)
  })

  it('does not take a Windows machine with a coarse primary pointer for a phone', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }))
    expect(as({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130', maxTouchPoints: 10, userAgentData: { mobile: false } })).toBe(false)
  })
})
