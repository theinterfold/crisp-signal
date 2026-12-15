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
    vi.stubEnv('VITE_FEE_FPC_ADDRESS', FPC)
    vi.stubEnv('VITE_MAINNET_FEE_FPC_ADDRESS', '')
    await expect(import('./config')).rejects.toThrow(/VITE_MAINNET_FEE_FPC_ADDRESS/)
    vi.resetModules()
    vi.stubEnv('VITE_MAINNET_FEE_FPC_ADDRESS', `0x${'cd'.repeat(32)}`)
    expect((await import('./config')).FEE_FPC_ADDRESS).toBe(`0x${'cd'.repeat(32)}`)
  })
})
