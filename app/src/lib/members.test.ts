import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Address } from 'viem'
import { rawCid } from './cid'
import { censusOf, loadVoterList, votesOf } from './members'

const A = '0x00000000000000000000000000000000000000AA'
const B = '0x00000000000000000000000000000000000000bb'

describe('the voter tree', () => {
  // `@crisp-e3/aztec` and the Noir contract test the same root for these addresses.
  const ROOT = 10171667482734343676250457260355035862904278849176822140610980340878992347210n
  const members: Address[] = [A, B, '0xc7a81aa62520BeabA81D9eB46E4152A4B040120f']
  const serve = async (addresses: Address[], votes?: number[]) => {
    const bytes = new TextEncoder().encode(JSON.stringify({ schema: 'crisp-signal/voters@1', addresses, votes }))
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes)))
    return rawCid(bytes)
  }
  afterEach(() => vi.unstubAllGlobals())

  it('has the root ballots are proven against', async () => {
    const cid = await serve(members)
    await expect(loadVoterList(cid, ROOT)).resolves.toMatchObject({ members })
  }, 60_000) // the first test loads the SDK

  it('covers the votes of each address, so a list with other votes is refused', async () => {
    const votes = [3, 1, 40]
    const { root } = await censusOf({ addresses: members, votes })
    expect(root).not.toBe(ROOT)
    const list = await loadVoterList(await serve(members, votes), root)
    expect(list.votes).toEqual(votes)
    expect(votesOf(list, members[2].toLowerCase() as Address)).toBe(40)
    await expect(loadVoterList(await serve(members, [4, 1, 40]), root)).rejects.toThrow(/not the one this poll commits to/)
  })

  it('refuses a list that is not the one the poll commits to', async () => {
    const cid = await serve(members.slice(0, 2))
    await expect(loadVoterList(cid, ROOT)).rejects.toThrow(/not the one this poll commits to/)
  })
})
