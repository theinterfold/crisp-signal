import { afterEach, describe, expect, it, vi } from 'vitest'

/** `config.ts` reads `import.meta.env` when it loads: load it fresh under a controlled environment. */
async function loadConfig(env: Record<string, string>) {
  vi.resetModules()
  vi.stubEnv('VITE_NETWORK', 'testnet')
  vi.stubEnv('VITE_CRISP_SERVER_URL', '')
  vi.stubEnv('VITE_L1_RPC_URL', '')
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  return import('./config')
}

const PROGRAM = '0x3ca77E5dAAE6326b40fd5eF1Af32a83383D1fadf'
const AZTEC = `0x${'0a1b2c3d'.repeat(8)}`
const stubMainnetPins = () => {
  vi.stubEnv('VITE_MAINNET_CRISP_PROGRAM_ADDRESS', PROGRAM)
  vi.stubEnv('VITE_MAINNET_CRISP_AZTEC_ADDRESS', AZTEC)
  vi.stubEnv('VITE_MAINNET_L1_RPC_URL', 'https://ethereum-rpc.publicnode.com/')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('config', () => {
  it('reads Ethereum through the CRISP server, not a provider', async () => {
    const { CRISP_SERVER_URL, RPC_URL } = await loadConfig({})
    expect(CRISP_SERVER_URL).toBe('https://private-crisp.theinterfold.com/aztec')
    expect(RPC_URL).toBe('https://private-crisp.theinterfold.com/aztec/chain/rpc')
  })

  it('follows the configured server', async () => {
    const { RPC_URL } = await loadConfig({ VITE_CRISP_SERVER_URL: 'https://crisp.example.org/aztec/' })
    expect(RPC_URL).toBe('https://crisp.example.org/aztec/chain/rpc')
  })

  it('takes a local-development override instead', async () => {
    const { RPC_URL } = await loadConfig({ VITE_L1_RPC_URL: 'http://127.0.0.1:8545/' })
    expect(RPC_URL).toBe('http://127.0.0.1:8545')
  })

  const FPC = `0x${'ab'.repeat(32)}`
  it('uses the SponsoredFPC on the testnet unless a CrispFpc is set', async () => {
    expect((await loadConfig({ VITE_FEE_FPC_ADDRESS: '' })).FEE_FPC_ADDRESS).toBeUndefined()
    expect((await loadConfig({ VITE_FEE_FPC_ADDRESS: FPC.toUpperCase().replace('0X', '0x') })).FEE_FPC_ADDRESS).toBe(FPC)
  })

  it('refuses a malformed testnet FPC address', async () => {
    await expect(loadConfig({ VITE_FEE_FPC_ADDRESS: '0x9a4cFc4df48328c5c7212C88984BD75D8281A869' })).rejects.toThrow(/VITE_FEE_FPC_ADDRESS/)
    await expect(loadConfig({ VITE_FEE_FPC_ADDRESS: `0x${'0'.repeat(64)}` })).rejects.toThrow(/VITE_FEE_FPC_ADDRESS/)
  })

  it('defaults the testnet ZKPassport domain to poll-testnet and honours the override', async () => {
    expect((await loadConfig({ VITE_ZKPASSPORT_DOMAIN: '' })).ZKPASSPORT_DOMAIN).toBe('poll-testnet.theinterfold.com')
    expect((await loadConfig({ VITE_ZKPASSPORT_DOMAIN: 'x.example.org' })).ZKPASSPORT_DOMAIN).toBe('x.example.org')
  })

  it('mainnet takes only its own FPC variable and never the testnet one', async () => {
    vi.resetModules()
    vi.stubEnv('VITE_NETWORK', 'mainnet')
    vi.stubEnv('VITE_MAINNET_BOARD_ADDRESS', '0x9a4cFc4df48328c5c7212C88984BD75D8281A869')
    vi.stubEnv('VITE_MAINNET_CRISP_SERVER_URL', 'https://crisp.example.org/aztec')
    vi.stubEnv('VITE_MAINNET_ZKPASSPORT_DOMAIN', 'poll.example.org')
    stubMainnetPins()
    vi.stubEnv('VITE_FEE_FPC_ADDRESS', FPC)
    vi.stubEnv('VITE_MAINNET_FEE_FPC_ADDRESS', '')
    await expect(import('./config')).rejects.toThrow(/VITE_MAINNET_FEE_FPC_ADDRESS/)
    vi.resetModules()
    vi.stubEnv('VITE_MAINNET_FEE_FPC_ADDRESS', `0x${'cd'.repeat(32)}`)
    expect((await import('./config')).FEE_FPC_ADDRESS).toBe(`0x${'cd'.repeat(32)}`)
  })

  it('testnet has voter-list polls only when the build names their board', async () => {
    expect((await loadConfig({ VITE_MEMBERS_BOARD_ADDRESS: '' })).MEMBERS).toBeUndefined()
    expect((await loadConfig({ VITE_MEMBERS_BOARD_ADDRESS: PROGRAM })).MEMBERS).toMatchObject({ board: PROGRAM })
  })

  it('testnet has polls with gates only when the build names their board, and then needs the addresses of the gates it knows', async () => {
    const gates = { VITE_GATES_BOARD_ADDRESS: PROGRAM, VITE_ID_GATE_ADDRESS: AZTEC, VITE_LIST_GATE_ADDRESS: FPC }
    expect((await loadConfig({ ...gates, VITE_GATES_BOARD_ADDRESS: '' })).GATES).toBeUndefined()
    expect((await loadConfig(gates)).GATES).toMatchObject({ board: PROGRAM, idGate: AZTEC, listGate: FPC })
    await expect(loadConfig({ ...gates, VITE_LIST_GATE_ADDRESS: '' })).rejects.toThrow(/VITE_LIST_GATE_ADDRESS/)
  })

  it('mainnet pins the program and the Aztec contract and reads Ethereum from its own endpoint, not through the CRISP server', async () => {
    vi.resetModules()
    vi.stubEnv('VITE_NETWORK', 'mainnet')
    vi.stubEnv('VITE_MAINNET_BOARD_ADDRESS', '0x9a4cFc4df48328c5c7212C88984BD75D8281A869')
    vi.stubEnv('VITE_MAINNET_CRISP_SERVER_URL', 'https://crisp.example.org/aztec')
    vi.stubEnv('VITE_MAINNET_ZKPASSPORT_DOMAIN', 'poll.example.org')
    vi.stubEnv('VITE_MAINNET_FEE_FPC_ADDRESS', `0x${'cd'.repeat(32)}`)
    stubMainnetPins()
    const config = await import('./config')
    expect(config.PINNED_DEPLOYMENT).toEqual({ program: PROGRAM, aztecContract: AZTEC })
    expect(config.RPC_URL).toBe('https://ethereum-rpc.publicnode.com')
    expect(config.RPC_URL).not.toContain('crisp.example.org')
    // Voter-list polls and polls with gates are testnet pilots.
    expect(config.MEMBERS).toBeUndefined()
    expect(config.GATES).toBeUndefined()
  })

  it('mainnet refuses to load without a pin or the independent endpoint', async () => {
    for (const missing of ['VITE_MAINNET_CRISP_PROGRAM_ADDRESS', 'VITE_MAINNET_CRISP_AZTEC_ADDRESS', 'VITE_MAINNET_L1_RPC_URL']) {
      vi.resetModules()
      vi.stubEnv('VITE_NETWORK', 'mainnet')
      vi.stubEnv('VITE_MAINNET_BOARD_ADDRESS', '0x9a4cFc4df48328c5c7212C88984BD75D8281A869')
      vi.stubEnv('VITE_MAINNET_CRISP_SERVER_URL', 'https://crisp.example.org/aztec')
      vi.stubEnv('VITE_MAINNET_ZKPASSPORT_DOMAIN', 'poll.example.org')
      vi.stubEnv('VITE_MAINNET_FEE_FPC_ADDRESS', `0x${'cd'.repeat(32)}`)
      stubMainnetPins()
      vi.stubEnv(missing, '')
      await expect(import('./config')).rejects.toThrow(new RegExp(`${missing} is not set`))
    }
  })

  it('testnet pins nothing', async () => {
    expect((await loadConfig({})).PINNED_DEPLOYMENT).toBeUndefined()
  })

  it('connects only to hosts the build\'s Content-Security-Policy allows (the defaults are the ones it is built from)', async () => {
    const { contentSecurityPolicy } = await import('./csp')
    const { DEFAULT_HOSTS } = await import('./networkDefaults')
    const config = await loadConfig({})
    const connect = contentSecurityPolicy({ crispServer: DEFAULT_HOSTS.testnetCrispServer, aztecNode: DEFAULT_HOSTS.testnetAztecNode, ipfsGateway: DEFAULT_HOSTS.ipfsGateway }).split('; ').find((d) => d.startsWith('connect-src'))!
    for (const url of [config.CRISP_SERVER_URL, config.RPC_URL, config.AZTEC_NODE_URL, config.IPFS_GATEWAY]) expect(connect).toContain(new URL(url).origin)
  })
})
