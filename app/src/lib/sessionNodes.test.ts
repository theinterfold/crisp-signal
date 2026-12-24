import { describe, expect, it } from 'vitest'
import type { Address } from 'viem'
import { groupVoters, votersOf, type Gate, type SessionSnapshot } from './sessionNodes'

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
const [BIG, SMALL, STAKER, DUST, OUTSIDER] = [1, 2, 3, 4, 9].map(address)
const KEY = 'ab'.repeat(32)
/** BIG runs nodes 10 and 11, SMALL runs 12 and also stakes in 10; STAKER has 5 SESH in each of 10 and 12, DUST almost nothing in 11. */
const snapshot: SessionSnapshot = {
  contract: address(5),
  block: 1,
  addresses: [BIG, SMALL, STAKER, DUST],
  nodes: [
    [10, KEY, 0, [[0, 1e13], [1, 1e9], [2, 5e9]]],
    [11, 'cd'.repeat(32), 0, [[0, 1e13], [3, 1]]],
    [12, 'ef'.repeat(32), 1, [[1, 1e13], [2, 5e9]]],
  ],
}
const none: Gate = { operators: false, minNodes: 1, perNode: false, contributors: false, minStake: 0, nodes: '', extra: '' }
const voters = (gate: Partial<Gate>) => votersOf(snapshot, { ...none, ...gate })

describe('the voters a gate takes', () => {
  it('counts an operator once, and drops those below the node count', () => {
    expect(voters({ operators: true }).members).toEqual([BIG, SMALL])
    expect(voters({ operators: true, minNodes: 2 }).members).toEqual([BIG])
  })

  it('gives an operator a vote for each node taken when asked to, and everyone else one', () => {
    const everyone = { operators: true, perNode: true, contributors: true, extra: `${OUTSIDER} ${BIG}` }
    expect(voters(everyone)).toMatchObject({ members: [BIG, SMALL, STAKER, DUST, OUTSIDER], votes: [2, 1, 1, 1, 1] })
    expect(voters({ ...everyone, perNode: false }).votes).toBeUndefined()
    // One node each is one vote each, which a list does not spell out.
    expect(voters({ ...everyone, nodes: '11 12' }).votes).toBeUndefined()
  })

  it('takes stakers who run no node, by their total stake', () => {
    expect(voters({ contributors: true }).members).toEqual([STAKER, DUST])
    expect(voters({ contributors: true, minStake: 10 }).members).toEqual([STAKER])
    expect(voters({ contributors: true, minStake: 10.1 }).members).toEqual([])
  })

  it('narrows both to the chosen nodes, by id or key, and names a node it does not know', () => {
    expect(voters({ operators: true, contributors: true, nodes: '11' }).members).toEqual([BIG, DUST])
    expect(voters({ operators: true, nodes: `0x${KEY.toUpperCase()}, 12` }).members).toEqual([BIG, SMALL])
    // STAKER has 10 SESH in all, but 5 in this node.
    expect(voters({ contributors: true, minStake: 10, nodes: '12' }).members).toEqual([])
    expect(voters({ operators: true, nodes: '10 999' }).problems).toHaveLength(1)
  })

  it('adds pasted addresses, giving nobody a second vote', () => {
    expect(voters({ operators: true, extra: `${OUTSIDER} ${BIG}` })).toMatchObject({ members: [BIG, SMALL, OUTSIDER], operators: 2, extra: 1 })
    expect(voters({ extra: OUTSIDER }).members).toEqual([OUTSIDER])
    expect(voters({ extra: 'nope' }).problems).toHaveLength(1)
  })
})

it('tells who is on a list from the snapshot, not from its creator', () => {
  const groups = groupVoters(snapshot, [BIG, DUST, OUTSIDER])
  expect(groups).toMatchObject({ operators: 1, contributors: 1, others: 1, allOperators: 2, allContributors: 2 })
  expect([BIG, DUST, OUTSIDER].map(groups.of)).toEqual(['operator', 'contributor', 'other'])
  expect([BIG, SMALL, DUST, OUTSIDER].map(groups.nodes)).toEqual([2, 1, 0, 0])
})
