import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Address } from 'viem'
import { rawCid } from './cid'
import { loadVoterList } from './members'

const A = '0x00000000000000000000000000000000000000AA'
const B = '0x00000000000000000000000000000000000000bb'

describe('the voter tree', () => {
  // `@crisp-e3/aztec` and the Noir contract test the same root for these addresses.
  const ROOT = 10171667482734343676250457260355035862904278849176822140610980340878992347210n
  const members: Address[] = [A, B, '0xc7a81aa62520BeabA81D9eB46E4152A4B040120f']
  const serve = async (addresses: Address[]) => {
    const bytes = new TextEncoder().encode(JSON.stringify({ schema: 'crisp-signal/voters@1', addresses }))
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes)))
    return rawCid(bytes)
  }
  afterEach(() => vi.unstubAllGlobals())

  it('has the root ballots are proven against', async () => {
    const cid = await serve(members)
    await expect(loadVoterList(cid, ROOT)).resolves.toMatchObject({ members })
  }, 60_000) // the first test loads the SDK

  it('refuses a list that is not the one the poll commits to', async () => {
    const cid = await serve(members.slice(0, 2))
    await expect(loadVoterList(cid, ROOT)).rejects.toThrow(/not the one this poll commits to/)
  })
})
