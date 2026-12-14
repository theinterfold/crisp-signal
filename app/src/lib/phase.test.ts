import { describe, expect, it } from 'vitest'
import { E3Stage } from './abi'
import { countByFilter, matchesFilter, sortPolls } from './filters'
import { phaseOf } from './phase'
import type { AztecStatus } from './polls'

const NOW = 2_000_000
const aztec = (over: Partial<AztecStatus> = {}): AztecStatus => ({
  opened: true,
  keyPublished: true,
  closed: false,
  members: [],
  inputs: 0,
  txs: {} as AztecStatus['txs'],
  ...over,
})
const closed = { opensAt: NOW - 2000, closesAt: NOW - 1000 }
const poll = (over: Record<string, unknown> = {}) => ({
  stage: E3Stage.KeyPublished,
  ...closed,
  rootSubmitted: false,
  numInputs: 0,
  aztec: undefined as AztecStatus | undefined,
  ...over,
})

describe('phaseOf: no ballots', () => {
  it('(a) waiting for the root with inputs on Aztec, or Aztec unknown, is tallying', () => {
    expect(phaseOf(poll({ aztec: aztec({ closed: true, inputs: 3 }) }), NOW)).toBe('tallying')
    expect(phaseOf(poll(), NOW)).toBe('tallying')
    expect(phaseOf(poll({ aztec: aztec({ closed: false, inputs: 0 }) }), NOW)).toBe('tallying')
  })
  it('(b) a poll that failed key setup is failed', () => {
    expect(phaseOf(poll({ stage: E3Stage.Failed }), NOW)).toBe('failed')
    expect(phaseOf(poll({ stage: E3Stage.Failed, aztec: aztec({ keyPublished: false, closed: true }) }), NOW)).toBe('failed')
  })
  it('(c) root delivered with 0 inputs is no ballots', () => {
    expect(phaseOf(poll({ rootSubmitted: true }), NOW)).toBe('no-ballots')
  })
  it('(d) the same, after the E3 timed out, is still no ballots', () => {
    expect(phaseOf(poll({ stage: E3Stage.Failed, rootSubmitted: true }), NOW)).toBe('no-ballots')
  })
  it('(e) failed with inputs is failed', () => {
    expect(phaseOf(poll({ stage: E3Stage.Failed, rootSubmitted: true, numInputs: 4 }), NOW)).toBe('failed')
  })
  it('(f) closed on Aztec with 0 inputs, root not yet on Ethereum, is no ballots', () => {
    expect(phaseOf(poll({ aztec: aztec({ closed: true, inputs: 0 }) }), NOW)).toBe('no-ballots')
  })
  it('is never no ballots while voting is open', () => {
    expect(phaseOf(poll({ opensAt: NOW - 10, closesAt: NOW + 10, aztec: aztec({ closed: true }) }), NOW)).toBe('open')
  })
  it('a poll with a root and inputs is not no ballots', () => {
    expect(phaseOf(poll({ rootSubmitted: true, numInputs: 2 }), NOW)).toBe('tallying')
  })
})

describe('filters and sorting', () => {
  it('groups phases', () => {
    expect(matchesFilter('preparing', 'upcoming')).toBe(true)
    expect(matchesFilter('scheduled', 'upcoming')).toBe(true)
    expect(matchesFilter('decrypting', 'counting')).toBe(true)
    expect(matchesFilter('stalled', 'failed')).toBe(true)
    expect(matchesFilter('no-ballots', 'failed')).toBe(false)
    expect(matchesFilter('final', 'all')).toBe(true)
    expect(countByFilter(['open', 'open', 'tallying', 'no-ballots'])).toMatchObject({ all: 4, open: 2, counting: 1, 'no-ballots': 1, failed: 0 })
  })
  const items = [
    { poll: { createdAt: 1, closesAt: 50 }, phase: 'final' as const },
    { poll: { createdAt: 2, closesAt: 300 }, phase: 'open' as const },
    { poll: { createdAt: 3, closesAt: 200 }, phase: 'open' as const },
    { poll: { createdAt: 4, closesAt: 100 }, phase: 'tallying' as const },
  ]
  it('sorts', () => {
    const ids = (sort: 'newest' | 'closing' | 'closed') => sortPolls(items, sort, 150).map((i) => i.poll.createdAt)
    expect(ids('newest')).toEqual([4, 3, 2, 1])
    expect(ids('closing')).toEqual([3, 2, 4, 1])
    expect(ids('closed')).toEqual([4, 1, 3, 2])
  })
  it('puts closed polls before open ones under "recently closed"', () => {
    const mixed = [
      { poll: { createdAt: 1, closesAt: 90 }, phase: 'final' as const },
      { poll: { createdAt: 2, closesAt: 110 }, phase: 'open' as const },
      { poll: { createdAt: 3, closesAt: 40 }, phase: 'final' as const },
    ]
    expect(sortPolls(mixed, 'closed', 100).map((i) => i.poll.createdAt)).toEqual([1, 3, 2])
  })
})
