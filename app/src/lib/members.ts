import { useQuery } from '@tanstack/react-query'
import type { Census } from '@crisp-e3/aztec'
import type { Address } from 'viem'
import { MEMBERS, type PilotConfig } from '../config'
import { crispSignalMembersAbi } from './abi'
import { loadSdk } from './aztec'
import { fetchVoterList } from './ipfs'
import { loadPilotPoll, pilotClient, type PilotPoll } from './pilot'

/*
 * Voter-list polls, a testnet pilot: a poll of `CrispSignalMembers` takes one ballot from each address of a fixed list. The root of the
 * voter tree goes with the request from Ethereum to the Aztec contract, which checks every ballot against it; the board holds the IPFS
 * CID of the addresses. Voters do not register: they cast on Aztec with a signature of their own wallet. The choice is encrypted as in
 * every other poll, but which address a ballot belongs to is public.
 */

export function membersConfig(): PilotConfig {
  if (!MEMBERS) throw new Error('This site has no voter-list polls.')
  return MEMBERS
}

/** The poll's voters, checked against the root on Ethereum, and their leaves in the voter tree. */
export type VoterList = Census & { members: Address[] }

/** The voter tree ballots are proven against: one leaf per address with one vote, in the order of the published list. */
export async function censusOf(members: Address[]): Promise<VoterList> {
  const { censusFromList } = await loadSdk()
  return { members, ...censusFromList(members) }
}

/** Reads a voter list from IPFS and refuses it unless it is the one the root on Ethereum commits to. */
export async function loadVoterList(cid: string, committedRoot: bigint): Promise<VoterList> {
  const list = await censusOf(await fetchVoterList(cid))
  if (list.root !== committedRoot) throw new Error('The voter list on IPFS is not the one this poll commits to on Ethereum.')
  return list
}

/** Where a voter list is, and the root of its voter tree. */
export type VoterListRef = { censusCid: string; censusRoot: bigint }

export type MembersPoll = PilotPoll & VoterListRef

export async function loadMembersPoll(id: bigint): Promise<MembersPoll> {
  const { board } = membersConfig()
  const poll = await pilotClient.readContract({ address: board, abi: crispSignalMembersAbi, functionName: 'getPoll', args: [id] })
  return { ...(await loadPilotPoll('list', board, id, poll)), censusCid: poll.censusCid, censusRoot: poll.censusRoot }
}

/** Never changes for a poll, so it is read once. */
export const useVoterList = (list: VoterListRef | undefined) =>
  useQuery({
    queryKey: ['voter-list', list?.censusCid, list?.censusRoot.toString()],
    queryFn: () => loadVoterList(list!.censusCid, list!.censusRoot),
    enabled: list !== undefined,
    staleTime: Infinity,
  })
