import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Address } from 'viem'
import { E3Stage } from './abi'
import { rawCid } from './cid'
import { loadVoterList, phaseFacts } from './members'
import { phaseOf } from './phase'

const A = '0x00000000000000000000000000000000000000AA'
const B = '0x00000000000000000000000000000000000000bb'

describe('the voter tree', () => {
  // The CRISP server's tests expect the same root for these addresses (`indexer.rs`): it posts no other root for a poll.
  const ROOT = 10171667482734343676250457260355035862904278849176822140610980340878992347210n
  const members: Address[] = [A, B, '0xc7a81aa62520BeabA81D9eB46E4152A4B040120f']
  const serve = async (addresses: Address[]) => {
    const bytes = new TextEncoder().encode(JSON.stringify({ schema: 'crisp-signal/voters@1', addresses }))
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes)))
    return rawCid(bytes)
  }
  afterEach(() => vi.unstubAllGlobals())

  it('has the root the CRISP server builds', async () => {
    const cid = await serve(members)
    await expect(loadVoterList(cid, ROOT)).resolves.toMatchObject({ members })
  })

  it('refuses a list that is not the one the poll commits to', async () => {
    const cid = await serve(members.slice(0, 2))
    await expect(loadVoterList(cid, ROOT)).rejects.toThrow(/not the one this poll commits to/)
  })
})

describe('the phase of a voter-list poll', () => {
  const poll = { stage: E3Stage.KeyPublished, opensAt: 100, closesAt: 200, numInputs: 0 }
  const phase = (change: Partial<typeof poll>, now: number) => phaseOf(phaseFacts({ ...poll, ...change }, now), now)

  it('is open without any input while voting runs, and has no ballots only once it closed', () => {
    expect(phase({}, 99)).toBe('scheduled')
    expect(phase({}, 199)).toBe('open')
    expect(phase({}, 200)).toBe('no-ballots')
    expect(phase({ stage: E3Stage.Failed }, 5000)).toBe('no-ballots')
  })

  it('is tallied when it has inputs', () => {
    expect(phase({ numInputs: 1 }, 200)).toBe('tallying')
    expect(phase({ numInputs: 1, stage: E3Stage.Failed }, 5000)).toBe('failed')
    expect(phase({ numInputs: 1, stage: E3Stage.Complete }, 5000)).toBe('final')
  })
})
