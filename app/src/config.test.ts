import { describe, expect, it } from 'vitest'
import { CRISP_SERVER_URL, RPC_URL } from './config'

describe('config', () => {
  it('reads Ethereum through the CRISP server, not a provider', () => {
    expect(RPC_URL).toBe(`${CRISP_SERVER_URL}/chain/rpc`)
  })
})
