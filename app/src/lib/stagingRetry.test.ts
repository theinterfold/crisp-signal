import { describe, expect, it, vi } from 'vitest'
import {
  LOST_RACE_ATTEMPTS,
  LOST_RACE_GIVE_UP,
  RATE_MAX_MS,
  RATE_START_MS,
  RATE_WAIT_MS,
  ROOT_RETRY_MS,
  ROOT_WAIT_MS,
  STALE_RETRIES,
  classifyRefusal,
  findLanded,
  lostRace,
  retryLostRace,
  stageWithRetries,
} from './stagingRetry'

const refusal = (status: number | string, body: string) => new Error(`CRISP server input staging failed (${status}): ${body}`)
const USED = refusal(400, 'The staging pass was already used')
const UNKNOWN = refusal(400, 'The staging pass names a census root this round has not had')
const STALE = refusal(400, 'The staging pass names a census root this round has superseded; prove against the newest census')
const BUSY = refusal(429, 'This round is receiving too many staging passes, try again shortly')

/** A staging harness: `outcomes` are what the server answers to each send, in order. */
function harness(outcomes: (Error | 'ok')[], start = 0, max = 8) {
  let used = start
  const proved: { counter: number; census: number }[] = []
  let census = 1
  const sent: string[] = []
  const sleeps: number[] = []
  let clock = 0
  const run = () =>
    stageWithRetries({
      takeCounter: () => {
        if (used >= max) throw new Error('out of passes')
        return used++
      },
      prove: async (counter) => {
        proved.push({ counter, census })
        return `pass-${counter}-${census}`
      },
      stage: async (pass) => {
        sent.push(pass)
        const next = outcomes.shift()
        if (next === undefined || next === 'ok') return 'attested'
        throw next
      },
      refresh: async () => void census++,
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
      now: () => clock,
    })
  return { run, proved, sent, sleeps, used: () => used }
}

describe('classifyRefusal', () => {
  it('reads the status and the refusal', () => {
    expect(classifyRefusal(USED)).toBe('tag-used')
    expect(classifyRefusal(UNKNOWN)).toBe('unknown-root')
    expect(classifyRefusal(STALE)).toBe('stale-root')
    expect(classifyRefusal(BUSY)).toBe('rate-limited')
    expect(classifyRefusal(refusal(429, 'anything'))).toBe('rate-limited')
    expect(classifyRefusal(refusal('400 Bad Request', 'The staging pass names a census root this round has superseded'))).toBe('stale-root')
    expect(classifyRefusal(refusal(400, 'The staging pass proof is invalid'))).toBe('other')
    expect(classifyRefusal(refusal(503, 'The staging pass was already used'))).toBe('other')
    expect(classifyRefusal(new Error('network down'))).toBe('other')
    expect(classifyRefusal('x')).toBe('other')
  })
})

describe('stageWithRetries', () => {
  it('stages with the first counter when nothing is refused', async () => {
    const h = harness(['ok'], 3)
    expect(await h.run()).toEqual({ attestation: 'attested', counter: 3 })
    expect(h.used()).toBe(4)
  })

  it('moves to the next counter when the tag was spent', async () => {
    const h = harness([USED, USED, 'ok'])
    expect((await h.run()).counter).toBe(2)
    expect(h.used()).toBe(3)
  })

  it('reports running out of counters on a spent tag', async () => {
    const h = harness([USED, USED], 0, 2)
    await expect(h.run()).rejects.toThrow('out of passes')
  })

  it('re-proves only the pass, against a fresh census, with the same counter, on a superseded root', async () => {
    const h = harness([STALE, 'ok'], 5)
    expect(await h.run()).toEqual({ attestation: 'attested', counter: 5 })
    expect(h.proved).toEqual([
      { counter: 5, census: 1 },
      { counter: 5, census: 2 },
    ])
    expect(h.sent).toEqual(['pass-5-1', 'pass-5-2'])
    expect(h.used()).toBe(6)
  })

  it('gives up after STALE_RETRIES re-proofs', async () => {
    const h = harness(Array.from({ length: STALE_RETRIES + 1 }, () => STALE))
    await expect(h.run()).rejects.toBe(STALE)
    expect(h.proved.map((p) => p.counter)).toEqual([0, 0, 0, 0])
    expect(h.used()).toBe(1)
  })

  it('resends the same pass while the server has not read the root, then gives up', async () => {
    const h = harness([UNKNOWN, UNKNOWN, 'ok'])
    expect((await h.run()).counter).toBe(0)
    expect(h.sent).toEqual(['pass-0-1', 'pass-0-1', 'pass-0-1'])
    expect(h.sleeps).toEqual([ROOT_RETRY_MS, ROOT_RETRY_MS])
    const never = harness(Array.from({ length: 100 }, () => UNKNOWN))
    await expect(never.run()).rejects.toBe(UNKNOWN)
    expect(never.used()).toBe(1)
    // Never past the window, and nothing is sent after it.
    expect(never.sleeps.reduce((a, b) => a + b, 0)).toBe(ROOT_WAIT_MS)
    expect(never.sent).toHaveLength(ROOT_WAIT_MS / ROOT_RETRY_MS)
  })

  it('backs off and resends the same pass on 429 without spending a counter', async () => {
    const h = harness([BUSY, BUSY, BUSY, BUSY, BUSY, BUSY, BUSY, 'ok'])
    expect((await h.run()).counter).toBe(0)
    expect(h.sleeps).toEqual([RATE_START_MS, 10_000, 20_000, 40_000, RATE_MAX_MS, RATE_MAX_MS, RATE_MAX_MS])
    expect(new Set(h.sent).size).toBe(1)
    expect(h.used()).toBe(1)
  })

  it('stops resending after the rate-limit window', async () => {
    const h = harness(Array.from({ length: 1000 }, () => BUSY))
    await expect(h.run()).rejects.toBe(BUSY)
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(RATE_WAIT_MS)
    // 0, 5, 15, 35, 75, 135, 195, 255 s: the wait after the last is cut to the window's end and no pass is sent after it.
    expect(h.sent).toHaveLength(8)
    expect(h.sleeps.at(-1)).toBe(45_000)
    expect(h.used()).toBe(1)
  })

  it('sends nothing past the earliest window still open', async () => {
    // The root is unknown at first, then the server is busy: the root window (3 min) closes while the rate window (5 min) is still open.
    const h = harness([UNKNOWN, ...Array.from({ length: 1000 }, () => BUSY)])
    await expect(h.run()).rejects.toBeInstanceOf(Error)
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(ROOT_WAIT_MS)
    expect(h.used()).toBe(1)
  })

  it('does not send after a window that closed while the pass was being proved again', async () => {
    let clock = 0
    const sent: string[] = []
    const outcomes: Error[] = [UNKNOWN, STALE]
    let proofs = 0
    const run = stageWithRetries({
      takeCounter: () => 0,
      // The re-proof (the second) takes 200 s: the root window (3 min) is over when it is done.
      prove: async () => {
        proofs++
        if (proofs === 2) clock += 200_000
        return `pass-${proofs}`
      },
      stage: async (pass) => {
        sent.push(pass)
        throw outcomes.shift() ?? new Error('unexpected send')
      },
      refresh: async () => {},
      sleep: async (ms) => void (clock += ms),
      now: () => clock,
    })
    await expect(run).rejects.toBe(STALE)
    expect(sent).toEqual(['pass-1', 'pass-1'])
  })

  it('reports any other refusal', async () => {
    const invalid = refusal(400, 'The staging pass proof is invalid')
    await expect(harness([invalid]).run()).rejects.toBe(invalid)
  })

  it('mixes the cases: busy, superseded, then spent, then accepted', async () => {
    const h = harness([BUSY, STALE, USED, 'ok'])
    expect(await h.run()).toEqual({ attestation: 'attested', counter: 1 })
    expect(h.proved).toEqual([
      { counter: 0, census: 1 },
      { counter: 0, census: 2 },
      { counter: 1, census: 2 },
    ])
  })
})

describe('lost race', () => {
  const revert = new Error('Assertion failed: parent is not the slot head')

  it('recognises the contract revert, and a drop only when the head moved', () => {
    expect(lostRace(revert, false)).toBe(true)
    expect(lostRace(new Error('Transaction 0x1 was dropped'), true)).toBe(true)
    expect(lostRace(new Error('Transaction 0x1 was dropped'), false)).toBe(false)
    const onChain = new Error('Transaction 0x1 reverted: reverted. Reason: unknown')
    expect(lostRace(onChain, true)).toBe(true)
    expect(lostRace(onChain, false)).toBe(false)
    expect(lostRace(new Error('boom'), true)).toBe(false)
  })

  it('retries with the new head, then succeeds', async () => {
    const attempt = vi.fn(async (n: number) => {
      if (n < 3) throw revert
      return `sent-${n}`
    })
    expect(await retryLostRace(attempt, async () => true)).toBe('sent-3')
    expect(attempt).toHaveBeenCalledTimes(3)
  })

  it('surfaces a clear message when it keeps losing', async () => {
    const attempt = vi.fn(async () => {
      throw revert
    })
    await expect(retryLostRace(attempt, async () => true)).rejects.toThrow(LOST_RACE_GIVE_UP)
    expect(attempt).toHaveBeenCalledTimes(LOST_RACE_ATTEMPTS)
  })

  it('does not retry other failures', async () => {
    const other = new Error('Simulation failed: something else')
    const attempt = vi.fn(async () => {
      throw other
    })
    await expect(retryLostRace(attempt, async () => true)).rejects.toBe(other)
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('retries an on-chain revert only if the head moved', async () => {
    const reverted = new Error('Transaction 0x1 reverted: reverted. Reason: unknown')
    const moved = vi.fn(async (n: number) => {
      if (n === 1) throw reverted
      return 'ok'
    })
    expect(await retryLostRace(moved, async () => true)).toBe('ok')
    const same = vi.fn(async () => {
      throw reverted
    })
    await expect(retryLostRace(same, async () => false)).rejects.toBe(reverted)
    expect(same).toHaveBeenCalledTimes(1)
  })

  it('retries a dropped transaction only if the head moved', async () => {
    const dropped = new Error('Transaction was dropped')
    const moved = vi.fn(async (n: number) => {
      if (n === 1) throw dropped
      return 'ok'
    })
    expect(await retryLostRace(moved, async () => true)).toBe('ok')
    const same = vi.fn(async () => {
      throw dropped
    })
    await expect(retryLostRace(same, async () => false)).rejects.toBe(dropped)
  })
})

describe('findLanded', () => {
  const logs = [
    { encryptedVoteHash: '0xAA', txHash: 'a' },
    { encryptedVoteHash: '0xbb', txHash: 'b' },
  ]
  it('finds the input by its ciphertext hash, whatever the case', () => {
    expect(findLanded(logs, '0xaa')?.txHash).toBe('a')
    expect(findLanded(logs, '0xBB')?.txHash).toBe('b')
  })
  it('is undefined when the ciphertext is not in the slot', () => {
    expect(findLanded(logs, '0xcc')).toBeUndefined()
    expect(findLanded([], '0xaa')).toBeUndefined()
  })
})
