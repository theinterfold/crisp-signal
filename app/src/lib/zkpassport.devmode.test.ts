import { beforeEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({ requests: [] as { devMode: boolean }[] }))

vi.mock('@zkpassport/sdk', () => ({
  NullifierType: { NON_SALTED: 1 },
  ZKPassport: class {
    async request(options: { devMode: boolean }) {
      sdk.requests.push(options)
      throw new Error('STOP: request built')
    }
  },
}))
vi.mock('@zkpassport/utils', () => ({ getProofData: () => ({ publicInputs: [] }) }))
vi.mock('qrcode', () => ({ default: { toDataURL: async () => '' }, toDataURL: async () => '' }))

const events = { onScanned: () => {}, onProving: () => {}, onRejected: () => {}, onError: () => {} }
const args = (allowMockDocuments: boolean) => ({
  domain: 'poll.example.org',
  scope: 'scope',
  rules: { minAge: 0, allowMockDocuments, nationalityMode: 0 as const, countries: [] },
  validitySeconds: 60,
  purpose: 'purpose',
  aztecAddress: '0x01',
  expected: { circuitsVersion: '0.23.0' },
  onProof: () => true,
})

beforeEach(() => {
  sdk.requests.length = 0
  vi.resetModules()
})

describe('ZKPassport dev mode', () => {
  it('is never asked for on mainnet, even for a poll that says it accepts test documents', async () => {
    vi.doMock('../config', async () => ({ ...(await vi.importActual<object>('../config')), IS_MAINNET: true }))
    const { requestPassportProof } = await import('./zkpassport')
    await expect(requestPassportProof(args(true), events)).rejects.toThrow(/test documents, which this network never does/)
    expect(sdk.requests).toHaveLength(0)
    // A normal mainnet poll gets a request with dev mode off.
    await expect(requestPassportProof(args(false), events)).rejects.toThrow('STOP: request built')
    expect(sdk.requests).toEqual([expect.objectContaining({ devMode: false })])
  }, 60_000)

  it('follows the poll on a testnet build', async () => {
    vi.doMock('../config', async () => ({ ...(await vi.importActual<object>('../config')), IS_MAINNET: false }))
    const { requestPassportProof } = await import('./zkpassport')
    await expect(requestPassportProof(args(true), events)).rejects.toThrow('STOP: request built')
    expect(sdk.requests).toEqual([expect.objectContaining({ devMode: true })])
  }, 60_000)
})
