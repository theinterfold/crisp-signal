import { useQuery } from '@tanstack/react-query'
import { createPublicClient, http, type Address, type Hex } from 'viem'
import { CHAIN, INTERFOLD_ADDRESS, MEMBERS, type MembersConfig } from '../config'
import { crispProgramAbi, crispSignalMembersAbi, E3Stage, interfoldAbi } from './abi'
import { loadCrispSdk } from './aztec'
import { fetchVoterList } from './ipfs'
import { isUnknownPoll } from './polls'

/*
 * Voter-list polls, a testnet pilot: a poll of `CrispSignalMembers` takes one ballot from each address of a fixed list. The board
 * holds the root of the voter tree and the IPFS CID of the addresses. Ballots go to `CRISPProgram` on Ethereum, signed by the voter's own wallet. The choice is encrypted as in
 * every other poll, but which address a ballot belongs to is public.
 */

export function membersConfig(): MembersConfig {
  if (!MEMBERS) throw new Error('This site has no voter-list polls.')
  return MEMBERS
}

/** Voter-list polls are read through their own endpoint: the CRISP server's answers only for its own contracts. */
export const membersClient = createPublicClient({ chain: CHAIN, transport: http(MEMBERS?.rpcUrl), batch: { multicall: true } })

/** The poll's voters, checked against the root on the board, and their leaves in the voter tree. */
export type VoterList = { members: Address[]; leaves: bigint[] }

/** The voter tree the CRISP server builds as well: one leaf per address with one vote, in ascending order of address. */
export async function censusOf(members: Address[]): Promise<VoterList & { root: bigint }> {
  const sdk = await loadCrispSdk()
  const leaves = members.map((member) => sdk.hashLeaf(member, 1n))
  return { members, leaves, root: sdk.generateMerkleTree(leaves).root }
}

/** Reads a voter list from IPFS and refuses it unless it is the one the board's root commits to. */
export async function loadVoterList(cid: string, committedRoot: bigint): Promise<VoterList> {
  const { root, ...list } = await censusOf(await fetchVoterList(cid))
  if (root !== committedRoot) throw new Error('The voter list on IPFS is not the one this poll commits to on Ethereum.')
  return list
}

export type MembersPoll = {
  id: bigint
  e3Id: bigint
  creator: Address
  createdAt: number
  metadataCid: string
  program: Address
  paramSet: number
  stage: E3Stage
  /** The committee's key commitment; zero until it has published its key. */
  committeeCommitment: Hex
  /** Unix seconds. */
  opensAt: number
  /** Unix seconds: the last moment a ballot can be committed. The E3's window ends later, once ciphertexts are published. */
  closesAt: number
  numOptions: number
  /** The voter list: its IPFS CID, and the root of its voter tree. */
  censusCid: string
  committedRoot: bigint
  /** The root the CRISP server posted for the round, which ballots are proven against; 0 until it has. */
  postedRoot: bigint
  /** Votes, re-votes and masks committed so far. */
  numInputs: number
  tally?: bigint[]
}

export async function loadMembersPoll(id: bigint): Promise<MembersPoll> {
  const { board, program } = membersConfig()
  const poll = await membersClient.readContract({ address: board, abi: crispSignalMembersAbi, functionName: 'getPoll', args: [id] })
  const args = [poll.e3Id] as const
  const [stage, e3, round, deadline] = await Promise.all([
    membersClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3Stage', args }),
    membersClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3', args }),
    membersClient.readContract({ address: program, abi: crispProgramAbi, functionName: 'getRoundData', args }),
    membersClient.readContract({ address: program, abi: crispProgramAbi, functionName: 'inputCommitmentDeadline', args }),
  ])
  if (e3.e3Program !== program) throw new Error(`This poll runs on ${e3.e3Program}, not on the program this site votes through.`)
  const [postedRoot, , numOptions, , , numberOfVotes] = round
  const tally = stage === E3Stage.Complete ? await membersClient.readContract({ address: program, abi: crispProgramAbi, functionName: 'decodeTally', args }) : undefined
  return {
    id,
    e3Id: poll.e3Id,
    creator: poll.creator,
    createdAt: Number(poll.createdAt),
    metadataCid: poll.metadataCid,
    program,
    paramSet: e3.paramSet,
    stage,
    committeeCommitment: e3.committeePublicKey,
    opensAt: Number(e3.inputWindow[0]),
    closesAt: Number(deadline),
    numOptions: Number(numOptions),
    censusCid: poll.censusCid,
    committedRoot: poll.censusRoot,
    postedRoot,
    numInputs: Number(numberOfVotes),
    tally: tally ? [...tally] : undefined,
  }
}

/** What `phaseOf` reads: on Ethereum the inputs are final once voting has closed, as an Aztec round's are once its root arrives. */
export const phaseFacts = (poll: Pick<MembersPoll, 'stage' | 'opensAt' | 'closesAt' | 'numInputs'>, now: number) => ({ ...poll, rootSubmitted: now >= poll.closesAt })

export const useMembersPoll = (id: bigint | undefined) =>
  useQuery({
    queryKey: ['members-poll', id?.toString()],
    queryFn: () => loadMembersPoll(id!),
    enabled: id !== undefined,
    retry: (failures, error) => !isUnknownPoll(error) && failures < 2,
    refetchInterval: (query) => (isUnknownPoll(query.state.error) ? false : 20_000),
  })

/** Never changes for a poll, so it is read once. */
export const useVoterList = (poll: Pick<MembersPoll, 'censusCid' | 'committedRoot'> | undefined) =>
  useQuery({
    queryKey: ['voter-list', poll?.censusCid, poll?.committedRoot.toString()],
    queryFn: () => loadVoterList(poll!.censusCid, poll!.committedRoot),
    enabled: poll !== undefined,
    staleTime: Infinity,
  })
