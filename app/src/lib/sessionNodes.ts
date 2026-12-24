import { useQuery } from '@tanstack/react-query'
import type { Address } from 'viem'
import { parseMembers } from './voterList'

/*
 * Who runs and who funds Session's nodes, read from its contract on Arbitrum at one block (`contracts/scripts/session-nodes.mjs`) and
 * shipped with the app. The create page builds voter lists from it, and the poll page says who is on a list by it, so neither has to
 * believe the list's creator.
 */

export type SessionSnapshot = {
  contract: string
  block: number
  /** Operators and stakers. */
  addresses: string[]
  /** `[id, ed25519 key, operator, [[staker, stake], …]]`, people as positions in `addresses`. */
  nodes: [number, string, number, [number, number][]][]
}

/** SESH has 9 decimals. */
const SESH = 1e9

/** Which addresses a voter list takes: any mix of operators, stakers and pasted addresses. */
export type Gate = {
  operators: boolean
  /** Only operators running at least this many nodes. */
  minNodes: number
  /** An operator has a vote for each of their nodes taken, not just one. Everyone else on the list has one. */
  perNode: boolean
  /** Stakers who run no node themselves. */
  contributors: boolean
  /** Only stakers with at least this much SESH in the nodes taken. */
  minStake: number
  /** Only the operators and stakers of these nodes, by id or public key; every node when blank. */
  nodes: string
  extra: string
}

export type Voters = { members: Address[]; /** Absent when everyone has one. */ votes?: number[]; operators: number; contributors: number; extra: number; problems: string[] }

const nodeCounts = (snapshot: SessionSnapshot) => {
  const counts = new Map<number, number>()
  for (const [, , operator] of snapshot.nodes) counts.set(operator, (counts.get(operator) ?? 0) + 1)
  return counts
}

function selectNodes(snapshot: SessionSnapshot, text: string) {
  const wanted = new Set(text.toLowerCase().split(/[\s,;]+/).filter(Boolean).map((entry) => entry.replace(/^0x/, '')))
  if (wanted.size === 0) return { nodes: snapshot.nodes, unknown: [] }
  const nodes = snapshot.nodes.filter(([id, key]) => wanted.has(String(id)) || wanted.has(key))
  const known = new Set(nodes.flatMap(([id, key]) => [String(id), key]))
  return { nodes, unknown: [...wanted].filter((entry) => !known.has(entry)) }
}

export function votersOf(snapshot: SessionSnapshot, gate: Gate): Voters {
  const problems: string[] = []
  const { nodes, unknown } = selectNodes(snapshot, gate.operators || gate.contributors ? gate.nodes : '')
  if (unknown.length > 0) problems.push(`No Session node has this id or key: ${unknown[0].slice(0, 20)}`)
  const pasted = parseMembers(gate.extra)
  if (pasted.invalid.length > 0) problems.push(`Not an Ethereum address: ${pasted.invalid[0].slice(0, 44)}`)

  const counts = nodeCounts(snapshot)
  const operators = new Map<number, number>()
  const stakes = new Map<number, number>()
  for (const [, , operator, stakers] of nodes) {
    if (gate.operators && counts.get(operator)! >= gate.minNodes) operators.set(operator, (operators.get(operator) ?? 0) + 1)
    if (gate.contributors) for (const [staker, stake] of stakers) if (!counts.has(staker)) stakes.set(staker, (stakes.get(staker) ?? 0) + stake)
  }
  const contributors = [...stakes].filter(([, stake]) => stake >= gate.minStake * SESH).map(([staker]) => staker)
  const session = [...operators.keys(), ...contributors].map((i) => snapshot.addresses[i])
  const { members } = parseMembers([...session, ...pasted.members].join(' '))
  const votesByAddress = new Map([...operators].map(([i, nodes]) => [snapshot.addresses[i], nodes]))
  const votes = gate.perNode ? members.map((member) => votesByAddress.get(member) ?? 1) : undefined
  return { members, votes: votes?.some((n) => n > 1) ? votes : undefined, operators: operators.size, contributors: contributors.length, extra: members.length - session.length, problems }
}

export type VoterGroup = 'operator' | 'contributor' | 'other'

/** What each address of a list is to Session at the snapshot's block, whatever the list's creator says. */
export function groupVoters(snapshot: SessionSnapshot, members: readonly Address[]) {
  const counts = nodeCounts(snapshot)
  const groups = new Map<string, VoterGroup>(snapshot.addresses.map((address, i) => [address, counts.has(i) ? 'operator' : 'contributor']))
  const of = (address: Address): VoterGroup => groups.get(address) ?? 'other'
  const nodesOf = new Map([...counts].map(([i, nodes]) => [snapshot.addresses[i], nodes]))
  const count = (group: VoterGroup) => members.filter((member) => of(member) === group).length
  /** How many nodes an address runs. */
  const nodes = (address: Address) => nodesOf.get(address) ?? 0
  return { of, nodes, operators: count('operator'), contributors: count('contributor'), others: count('other'), allOperators: counts.size, allContributors: snapshot.addresses.length - counts.size }
}

export const useSessionNodes = (enabled = true) =>
  useQuery({
    queryKey: ['session-nodes'],
    // Not part of any page's own code: only voter-list polls need it.
    queryFn: async () => {
      // Tested on the variable itself, so a mainnet build drops the file.
      if (import.meta.env.VITE_NETWORK === 'mainnet') throw new Error('This site has no voter-list polls.')
      return (await import('../data/sessionNodes.json')).default as unknown as SessionSnapshot
    },
    staleTime: Infinity,
    enabled,
  })
