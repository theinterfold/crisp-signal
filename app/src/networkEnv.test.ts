import { describe, expect, it } from 'vitest'
import { mainnetEnvError, mainnetEnvProblems, parseNetwork } from './networkEnv'

const complete = {
  VITE_MAINNET_BOARD_ADDRESS: '0x9a4cFc4df48328c5c7212C88984BD75D8281A869',
  VITE_MAINNET_CRISP_SERVER_URL: 'https://crisp.example.org/aztec',
  VITE_MAINNET_ZKPASSPORT_DOMAIN: 'poll.theinterfold.com',
}

describe('parseNetwork', () => {
  it('defaults to testnet and accepts the two names', () => {
    expect(parseNetwork(undefined)).toBe('testnet')
    expect(parseNetwork('')).toBe('testnet')
    expect(parseNetwork('testnet')).toBe('testnet')
    expect(parseNetwork('mainnet')).toBe('mainnet')
  })
  it('rejects anything else', () => {
    expect(() => parseNetwork('mainet')).toThrow(/VITE_NETWORK must be/)
  })
})

describe('mainnetEnvProblems', () => {
  it('accepts a complete environment', () => {
    expect(mainnetEnvProblems(complete)).toEqual([])
  })
  it('names every missing value', () => {
    const problems = mainnetEnvProblems({})
    expect(problems).toHaveLength(3)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_BOARD_ADDRESS is not set/)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_CRISP_SERVER_URL is not set/)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_ZKPASSPORT_DOMAIN is not set/)
    expect(mainnetEnvError(problems).message).toMatch(/VITE_NETWORK=mainnet cannot be built yet/)
  })
  it('ignores the testnet variables', () => {
    expect(
      mainnetEnvProblems({
        VITE_BOARD_ADDRESS: complete.VITE_MAINNET_BOARD_ADDRESS,
        VITE_CRISP_SERVER_URL: complete.VITE_MAINNET_CRISP_SERVER_URL,
        VITE_ZKPASSPORT_DOMAIN: complete.VITE_MAINNET_ZKPASSPORT_DOMAIN,
      }),
    ).toHaveLength(3)
  })
  it('rejects malformed values', () => {
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_BOARD_ADDRESS: '0x0000000000000000000000000000000000000000' })).toHaveLength(1)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_BOARD_ADDRESS: '0x1234' })).toHaveLength(1)
    // Mixed case with a wrong checksum: config.ts would throw when the app loads.
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_BOARD_ADDRESS: '0x9A4cFc4df48328c5c7212C88984BD75D8281A869' })).toHaveLength(1)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_BOARD_ADDRESS: '0x9a4cfc4df48328c5c7212c88984bd75d8281a869' })).toEqual([])
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_CRISP_SERVER_URL: 'http://crisp.example.org' })).toHaveLength(1)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_ZKPASSPORT_DOMAIN: 'https://poll.theinterfold.com' })).toHaveLength(1)
  })
})
