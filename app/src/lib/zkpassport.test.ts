import { describe, expect, it, vi } from 'vitest'

const bound: Array<[string, unknown]> = []
vi.mock('@zkpassport/sdk', () => {
  const builder: Record<string, unknown> = {}
  builder.gte = () => builder
  builder.in = () => builder
  builder.out = () => builder
  builder.bind = (key: string, value: unknown) => (bound.push([key, value]), builder)
  const done = () => ({
    url: 'https://zkpassport.id/r?d=x',
    requestId: 'id',
    onRequestReceived: () => {},
    onGeneratingProof: () => {},
    onReject: () => {},
    onError: () => {},
    onSuccess: () => {},
  })
  builder.done = done
  class ZKPassport {
    request = async () => builder
    cancelRequest = () => {}
  }
  return { ZKPassport, NullifierType: { NON_SALTED: 1 } }
})
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:' }, toDataURL: async () => 'data:' }))

import { aztecNetworkOf, requestPassportProof } from './zkpassport'
import { NationalityMode } from './polls'

const args = (aztecNetwork: 'aztec' | 'aztec_testnet') => ({
  domain: 'poll.theinterfold.com',
  scope: '0x01',
  rules: { minAge: 18, allowMockDocuments: false, nationalityMode: NationalityMode.None, countries: [] as string[] },
  validitySeconds: 3600,
  purpose: 'p',
  aztecAddress: '0x1234',
  aztecNetwork,
  expected: { circuitsVersion: '0.23.0' },
  onProof: () => true,
})
const events = { onScanned() {}, onProving() {}, onRejected() {}, onError() {} }

describe('requestPassportProof binds the Aztec network', () => {
  for (const network of ['aztec_testnet', 'aztec'] as const) {
    it(`binds ${network}`, async () => {
      bound.length = 0
      await requestPassportProof(args(network), events)
      expect(bound).toContainEqual(['chain', network])
      expect(bound).toContainEqual(['user_address', '0x1234'])
    })
  }
  it('refuses an unknown network', async () => {
    await expect(requestPassportProof(args('mainnet' as never), events)).rejects.toThrow(/Unknown Aztec network/)
  })
})

describe('aztecNetworkOf', () => {
  it('follows the Aztec node L1 chain', () => {
    expect(aztecNetworkOf(11155111)).toBe('aztec_testnet')
    expect(aztecNetworkOf(1)).toBe('aztec')
  })
  it('honours a valid override and fails closed otherwise', () => {
    expect(aztecNetworkOf(11155111, 'aztec')).toBe('aztec')
    expect(() => aztecNetworkOf(11155111, 'bogus')).toThrow(/must be aztec or aztec_testnet/)
    expect(() => aztecNetworkOf(5)).toThrow(/unknown/)
    expect(() => aztecNetworkOf(undefined)).toThrow(/unknown/)
  })
})
