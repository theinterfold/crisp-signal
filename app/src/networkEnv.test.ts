import { describe, expect, it } from 'vitest'
import { mainnetEnvError, mainnetEnvProblems, parseNetwork, testnetEnvProblems } from './networkEnv'

const complete = {
  VITE_MAINNET_BOARD_ADDRESS: '0x9a4cFc4df48328c5c7212C88984BD75D8281A869',
  VITE_MAINNET_CRISP_SERVER_URL: 'https://crisp.example.org/aztec',
  VITE_MAINNET_ZKPASSPORT_DOMAIN: 'poll.theinterfold.com',
  VITE_MAINNET_FEE_FPC_ADDRESS: '0x23e66d96c5505dfecf1cb8f61414c9a6446c6d737a686a88d8734199f77f14da',
  VITE_MAINNET_CRISP_PROGRAM_ADDRESS: '0x3ca77e5daae6326b40fd5ef1af32a83383d1fadf',
  VITE_MAINNET_CRISP_AZTEC_ADDRESS: '0x0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9',
  VITE_MAINNET_L1_RPC_URL: 'https://ethereum-rpc.publicnode.com',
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
    expect(problems).toHaveLength(7)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_BOARD_ADDRESS is not set/)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_CRISP_SERVER_URL is not set/)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_ZKPASSPORT_DOMAIN is not set/)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_FEE_FPC_ADDRESS is not set/)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_CRISP_PROGRAM_ADDRESS is not set/)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_CRISP_AZTEC_ADDRESS is not set/)
    expect(problems.join('\n')).toMatch(/VITE_MAINNET_L1_RPC_URL is not set/)
    expect(mainnetEnvError(problems).message).toMatch(/VITE_NETWORK=mainnet cannot be built yet/)
  })
  it('ignores the testnet variables', () => {
    expect(
      mainnetEnvProblems({
        VITE_BOARD_ADDRESS: complete.VITE_MAINNET_BOARD_ADDRESS,
        VITE_CRISP_SERVER_URL: complete.VITE_MAINNET_CRISP_SERVER_URL,
        VITE_ZKPASSPORT_DOMAIN: complete.VITE_MAINNET_ZKPASSPORT_DOMAIN,
        VITE_FEE_FPC_ADDRESS: complete.VITE_MAINNET_FEE_FPC_ADDRESS,
      }),
    ).toHaveLength(7)
  })
  it('rejects malformed values', () => {
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_BOARD_ADDRESS: '0x0000000000000000000000000000000000000000' })).toHaveLength(1)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_BOARD_ADDRESS: '0x1234' })).toHaveLength(1)
    // Mixed case with a wrong checksum: config.ts would throw when the app loads.
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_BOARD_ADDRESS: '0x9A4cFc4df48328c5c7212C88984BD75D8281A869' })).toHaveLength(1)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_BOARD_ADDRESS: '0x9a4cfc4df48328c5c7212c88984bd75d8281a869' })).toEqual([])
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_CRISP_SERVER_URL: 'http://crisp.example.org' })).toHaveLength(1)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_ZKPASSPORT_DOMAIN: 'https://poll.theinterfold.com' })).toHaveLength(1)
    // The fee payer is an Aztec address (32 bytes), never zero.
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_FEE_FPC_ADDRESS: '0x9a4cFc4df48328c5c7212C88984BD75D8281A869' })).toHaveLength(1)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_FEE_FPC_ADDRESS: `0x${'0'.repeat(64)}` })).toHaveLength(1)
    // The pins are exactly one 20-byte and one 32-byte address, never zero.
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_CRISP_PROGRAM_ADDRESS: complete.VITE_MAINNET_CRISP_AZTEC_ADDRESS })).toHaveLength(1)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_CRISP_AZTEC_ADDRESS: complete.VITE_MAINNET_CRISP_PROGRAM_ADDRESS })).toHaveLength(1)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_CRISP_AZTEC_ADDRESS: `0x${'0'.repeat(64)}` })).toHaveLength(1)
  })
  it('requires an https Ethereum endpoint that is not the CRISP server\'s host', () => {
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_L1_RPC_URL: 'http://127.0.0.1:8545' }).join()).toMatch(/VITE_MAINNET_L1_RPC_URL is not a valid url/)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_L1_RPC_URL: 'https://crisp.example.org/aztec/chain/rpc' }).join()).toMatch(/must not be one the server operator controls/)
    // The same host on another port is still the server operator's.
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_L1_RPC_URL: 'https://crisp.example.org:8443/rpc' }).join()).toMatch(/must not be one the server operator controls/)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_CRISP_SERVER_URL: 'https://CRISP.example.org:9000/aztec', VITE_MAINNET_L1_RPC_URL: 'https://crisp.example.org/rpc' }).join()).toMatch(/must not be one the server operator controls/)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_L1_RPC_URL: 'https://rpc.crisp.example.org' })).toEqual([])
  })
})

describe('mainnet optional URLs', () => {
  it('accepts them unset or https and refuses anything else, so a typo fails the build', () => {
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_AZTEC_NODE_URL: 'https://aztec-mainnet.drpc.org', VITE_IPFS_GATEWAY: 'https://gateway.pinata.cloud/ipfs/' })).toEqual([])
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_AZTEC_NODE_URL: 'aztec-mainnet.drpc.org' }).join()).toMatch(/VITE_MAINNET_AZTEC_NODE_URL is not a valid https URL/)
    expect(mainnetEnvProblems({ ...complete, VITE_MAINNET_AZTEC_EXPLORER_URL: 'http://aztecscan.xyz' }).join()).toMatch(/VITE_MAINNET_AZTEC_EXPLORER_URL/)
    expect(mainnetEnvProblems({ ...complete, VITE_IPFS_GATEWAY: 'ipfs://x' }).join()).toMatch(/VITE_IPFS_GATEWAY/)
  })
})

describe('testnetEnvProblems', () => {
  it('accepts an unset or valid FPC and flags a malformed one', () => {
    expect(testnetEnvProblems({})).toEqual([])
    expect(testnetEnvProblems({ VITE_FEE_FPC_ADDRESS: `0x${'ab'.repeat(32)}` })).toEqual([])
    expect(testnetEnvProblems({ VITE_FEE_FPC_ADDRESS: '0x1234' })).toHaveLength(1)
    expect(testnetEnvProblems({ VITE_MEMBERS_BOARD_ADDRESS: '0x1234' })).toHaveLength(1)
    expect(testnetEnvProblems({ VITE_GATES_BOARD_ADDRESS: '0x1234', VITE_ID_GATE_ADDRESS: '0x1234' })).toHaveLength(3)
  })
})
