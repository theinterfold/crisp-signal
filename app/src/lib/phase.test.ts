import { describe, expect, it } from 'vitest'
import { E3Stage } from './abi'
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

