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
})
