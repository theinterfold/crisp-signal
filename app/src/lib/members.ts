import { useQuery } from '@tanstack/react-query'
import type { Census } from '@crisp-e3/aztec'
import { createPublicClient, http, type Address, type Hex } from 'viem'
import { CHAIN, INTERFOLD_ADDRESS, MEMBERS, type MembersConfig } from '../config'
import { crispAztecProgramAbi, crispSignalMembersAbi, E3Stage, interfoldAbi } from './abi'
import { getNode, loadSdk } from './aztec'
import { fetchVoterList } from './ipfs'
import { isUnknownPoll } from './polls'

/*
 * Voter-list polls, a testnet pilot: a poll of `CrispSignalMembers` takes one ballot from each address of a fixed list. The root of the
 * voter tree goes with the request from Ethereum to the Aztec contract, which checks every ballot against it; the board holds the IPFS
 * CID of the addresses. Voters do not register: they cast on Aztec with a signature of their own wallet. The choice is encrypted as in
 * every other poll, but which address a ballot belongs to is public.
 */

export function membersConfig(): MembersConfig {
  if (!MEMBERS) throw new Error('This site has no voter-list polls.')
  return MEMBERS
}

/** Voter-list polls are read through their own endpoint: the CRISP server's answers only for its own contracts. */
export const membersClient = createPublicClient({ chain: CHAIN, transport: http(MEMBERS?.rpcUrl), batch: { multicall: true } })

export type MembersDeployment = {
  /** `CRISPAztecListProgram` on Ethereum. */
  program: Address
  /** `CrispAztecList`, 32 bytes hex. */
  aztecContract: Hex
}

let deployment: Promise<MembersDeployment> | undefined
/** The program the board requests rounds from, and the Aztec contract that program is wired to. */
export function loadMembersDeployment(): Promise<MembersDeployment> {
  deployment ??= (async () => {
    const program = await membersClient.readContract({ address: membersConfig().board, abi: crispSignalMembersAbi, functionName: 'CRISP_PROGRAM' })
    const aztecContract = await membersClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'l2Program' })
    if (BigInt(aztecContract) === 0n) throw new Error('The voter-list program on Ethereum is not wired to an Aztec contract yet.')
    return { program, aztecContract }
  })()
  deployment.catch(() => (deployment = undefined))
  return deployment
}

/** The poll's voters, checked against the root on the board, and their leaves in the voter tree. */
export type VoterList = Census & { members: Address[] }

/** The voter tree ballots are proven against: one leaf per address with one vote, in the order of the published list. */
export async function censusOf(members: Address[]): Promise<VoterList> {
  const { censusFromList } = await loadSdk()
  return { members, ...censusFromList(members) }
}

/** Reads a voter list from IPFS and refuses it unless it is the one the board's root commits to. */
export async function loadVoterList(cid: string, committedRoot: bigint): Promise<VoterList> {
  const list = await censusOf(await fetchVoterList(cid))
  if (list.root !== committedRoot) throw new Error('The voter list on IPFS is not the one this poll commits to on Ethereum.')
  return list
}

/** A round as the public logs of the Aztec contract show it. */
export type ListRound = {
  /** The root ballots are checked against. */
  censusRoot: bigint
  /** The committee key has reached Aztec: ballots can be cast. */
  keyPublished: boolean
  closed: boolean
  /** Votes, re-votes and masks committed. */
  inputs: number
  txs: { opened: string; keyPublished?: string; closed?: string }
}

/** Undefined until the round has reached Aztec. */
async function loadListRound(e3Id: bigint): Promise<ListRound | undefined> {
  const [{ readLogs }, { AztecAddress }, node, { aztecContract }] = await Promise.all([loadSdk(), import('@aztec-labs/aztec.js/addresses'), getNode(), loadMembersDeployment()])
  const contract = AztecAddress.fromStringUnsafe(aztecContract)
  const [[opened], [key], [closed], inputs] = await Promise.all([
    readLogs(node, contract, 'CensusRoot', INTERFOLD_ADDRESS, { e3Id }),
    readLogs(node, contract, 'KeyPublished', INTERFOLD_ADDRESS, { e3Id }),
    readLogs(node, contract, 'RoundClosed', INTERFOLD_ADDRESS, { e3Id }),
    readLogs(node, contract, 'InputCommitted', INTERFOLD_ADDRESS, { e3Id }),
  ])
  if (!opened) return undefined
  return {
    censusRoot: opened.root,
    keyPublished: key !== undefined,
    closed: closed !== undefined,
    inputs: inputs.length,
    txs: { opened: opened.origin.txHash, keyPublished: key?.origin.txHash, closed: closed?.origin.txHash },
  }
}

export type MembersPoll = {
  id: bigint
  e3Id: bigint
  creator: Address
  createdAt: number
  metadataCid: string
  program: Address
  aztecContract: Hex
  paramSet: number
  stage: E3Stage
  /** Unix seconds. */
  opensAt: number
  closesAt: number
  numOptions: number
  /** The voter list: its IPFS CID, and the root of its voter tree. */
  censusCid: string
  censusRoot: bigint
  /** The round's input root arrived on Ethereum, and how many inputs it holds. */
  rootSubmitted: boolean
  numInputs: number
  tally?: bigint[]
  /** Undefined when the Aztec node cannot be read. */
  aztec?: Omit<ListRound, 'txs' | 'censusRoot'> & { censusRoot?: bigint; txs: Partial<ListRound['txs']> }
}

const NOT_ON_AZTEC_YET = { keyPublished: false, closed: false, inputs: 0, txs: {} }

export async function loadMembersPoll(id: bigint): Promise<MembersPoll> {
  const [poll, { program, aztecContract }] = await Promise.all([
    membersClient.readContract({ address: membersConfig().board, abi: crispSignalMembersAbi, functionName: 'getPoll', args: [id] }),
    loadMembersDeployment(),
  ])
  const args = [poll.e3Id] as const
  const [stage, e3, round, aztec] = await Promise.all([
    membersClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3Stage', args }),
    membersClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3', args }),
    membersClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'getRound', args }),
    loadListRound(poll.e3Id).then(
      (found) => found ?? NOT_ON_AZTEC_YET,
      (error) => {
        console.warn('Could not read the round from Aztec', error)
        return undefined
      },
    ),
  ])
  const tally = stage === E3Stage.Complete ? await membersClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'decodeTally', args }) : undefined
  return {
    id,
    e3Id: poll.e3Id,
    creator: poll.creator,
    createdAt: Number(poll.createdAt),
    metadataCid: poll.metadataCid,
    program,
    aztecContract,
    paramSet: e3.paramSet,
    stage,
    opensAt: Number(e3.inputWindow[0]),
    closesAt: Number(e3.inputWindow[1]),
    numOptions: Number(round.numOptions),
    censusCid: poll.censusCid,
    censusRoot: poll.censusRoot,
    rootSubmitted: round.rootSubmitted,
    numInputs: Number(round.numInputs),
    tally: tally ? [...tally] : undefined,
    aztec,
  }
}

export const useMembersPoll = (id: bigint | undefined) =>
  useQuery({
    queryKey: ['members-poll', id?.toString()],
    queryFn: () => loadMembersPoll(id!),
    enabled: id !== undefined,
    retry: (failures, error) => !isUnknownPoll(error) && failures < 2,
    refetchInterval: (query) => (isUnknownPoll(query.state.error) ? false : 20_000),
  })

/** Never changes for a poll, so it is read once. */
export const useVoterList = (poll: Pick<MembersPoll, 'censusCid' | 'censusRoot'> | undefined) =>
  useQuery({
    queryKey: ['voter-list', poll?.censusCid, poll?.censusRoot.toString()],
    queryFn: () => loadVoterList(poll!.censusCid, poll!.censusRoot),
    enabled: poll !== undefined,
    staleTime: Infinity,
  })
