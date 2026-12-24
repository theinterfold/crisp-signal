import { useQuery } from '@tanstack/react-query'
import type { RemoteInputConfig } from '@crisp-e3/aztec'
import { createPublicClient, getAddress, http, type Address, type Hex } from 'viem'
import { CHAIN, GATES, INTERFOLD_ADDRESS, MEMBERS } from '../config'
import { crispAztecProgramAbi, crispSignalGatedAbi, crispSignalMembersAbi, E3Stage, interfoldAbi } from './abi'
import { getNode, loadSdk } from './aztec'
import { isUnknownPoll } from './polls'

/*
 * What the testnet pilots share: voter-list polls (`members.ts`) and polls with gates (`gates.ts`). Each has a board, a CRISP program,
 * an Aztec contract and a CRISP server of its own, and numbers its polls from 0.
 */

/** Pilot polls are read through their own endpoint: a CRISP server's answers only for its own contracts. */
export const pilotClient = createPublicClient({ chain: CHAIN, transport: http((MEMBERS ?? GATES)?.rpcUrl), batch: { multicall: true } })

export type PilotDeployment = {
  /** The CRISP program on Ethereum. */
  program: Address
  /** Its Aztec contract, 32 bytes hex. */
  aztecContract: Hex
}

const deployments = new Map<Address, Promise<PilotDeployment>>()
/** The program a board requests rounds from, and the Aztec contract that program is wired to. */
export function loadPilotDeployment(board: Address): Promise<PilotDeployment> {
  let deployment = deployments.get(board)
  if (!deployment) {
    deployment = (async () => {
      const program = await pilotClient.readContract({ address: board, abi: crispSignalGatedAbi, functionName: 'CRISP_PROGRAM' })
      const aztecContract = await pilotClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'l2Program' })
      if (BigInt(aztecContract) === 0n) throw new Error('The CRISP program on Ethereum is not wired to an Aztec contract yet.')
      return { program, aztecContract }
    })()
    deployment.catch(() => deployments.delete(board))
    deployments.set(board, deployment)
  }
  return deployment
}

/** A pilot's CRISP server, once it is known to serve the program and the Aztec contract Ethereum names. */
export async function loadPilotServer({ board, crispServerUrl }: { board: Address; crispServerUrl: string }, kind: string): Promise<RemoteInputConfig> {
  const [{ getRemoteInputConfig }, { program, aztecContract }] = await Promise.all([loadSdk(), loadPilotDeployment(board)])
  const config = await getRemoteInputConfig(crispServerUrl)
  if (config.kind !== kind || getAddress(config.program) !== program || BigInt(config.aztec_contract) !== BigInt(aztecContract)) {
    throw new Error('The CRISP server does not serve the program of these polls.')
  }
  return config
}

/** A round as the public logs of its Aztec contract show it. */
export type PilotRound = {
  opened: boolean
  /** The committee key has reached Aztec: ballots can be cast. */
  keyPublished: boolean
  closed: boolean
  /** The voting keys registered, in a poll with gates. */
  members: Address[]
  /** Votes, re-votes and masks committed. */
  inputs: number
  txs: { opened?: string; keyPublished?: string; closed?: string }
}

/** Where a pilot's polls live on the site, which also tells the two kinds apart. */
export type PilotPath = 'list' | 'gated'

/** Every log is read at one block, so that they show one moment of the round. */
async function loadPilotRound(path: PilotPath, e3Id: bigint, aztecContract: Hex): Promise<PilotRound> {
  const [{ readLogs }, { AztecAddress }, node] = await Promise.all([loadSdk(), import('@aztec-labs/aztec.js/addresses'), getNode()])
  const contract = AztecAddress.fromStringUnsafe(aztecContract)
  const range = { e3Id, toBlock: Number(await node.getBlockNumber()) + 1 }
  const [[opened], [key], [closed], inputs, registered] = await Promise.all([
    path === 'list' ? readLogs(node, contract, 'CensusRoot', INTERFOLD_ADDRESS, range) : readLogs(node, contract, 'RoundOpened', INTERFOLD_ADDRESS, range),
    readLogs(node, contract, 'KeyPublished', INTERFOLD_ADDRESS, range),
    readLogs(node, contract, 'RoundClosed', INTERFOLD_ADDRESS, range),
    readLogs(node, contract, 'InputCommitted', INTERFOLD_ADDRESS, range),
    path === 'list' ? [] : readLogs(node, contract, 'MemberRegistered', INTERFOLD_ADDRESS, range),
  ])
  return {
    opened: opened !== undefined,
    keyPublished: key !== undefined,
    closed: closed !== undefined,
    members: registered.map((log) => log.slot),
    inputs: inputs.length,
    txs: { opened: opened?.origin.txHash, keyPublished: key?.origin.txHash, closed: closed?.origin.txHash },
  }
}

export type PilotPoll = PilotDeployment & {
  path: PilotPath
  board: Address
  id: bigint
  e3Id: bigint
  creator: Address
  createdAt: number
  metadataCid: string
  /** What the round was requested with, in its program's encoding. */
  customParams: Hex
  paramSet: number
  stage: E3Stage
  /** Unix seconds. */
  opensAt: number
  closesAt: number
  numOptions: number
  /** The round's input root arrived on Ethereum, and how many inputs it holds. */
  rootSubmitted: boolean
  numInputs: number
  tally?: bigint[]
  /** Undefined when the Aztec node cannot be read. */
  aztec?: PilotRound
}

/** What every pilot board keeps of a poll. */
type BoardPoll = { e3Id: bigint; creator: Address; createdAt: bigint; metadataCid: string }

/** `withAztec`: also read the round on Aztec, which loads its stack. */
export async function loadPilotPoll(path: PilotPath, board: Address, id: bigint, poll: BoardPoll, withAztec = true): Promise<PilotPoll> {
  const { program, aztecContract } = await loadPilotDeployment(board)
  const args = [poll.e3Id] as const
  const [stage, e3, round, aztec] = await Promise.all([
    pilotClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3Stage', args }),
    pilotClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3', args }),
    pilotClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'getRound', args }),
    withAztec
      ? loadPilotRound(path, poll.e3Id, aztecContract).catch((error) => {
          console.warn('Could not read the round from Aztec', error)
          return undefined
        })
      : undefined,
  ])
  const tally = stage === E3Stage.Complete ? await pilotClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'decodeTally', args }) : undefined
  return {
    path,
    board,
    program,
    aztecContract,
    id,
    e3Id: poll.e3Id,
    creator: poll.creator,
    createdAt: Number(poll.createdAt),
    metadataCid: poll.metadataCid,
    customParams: e3.customParams,
    paramSet: e3.paramSet,
    stage,
    opensAt: Number(e3.inputWindow[0]),
    closesAt: Number(e3.inputWindow[1]),
    numOptions: Number(round.numOptions),
    rootSubmitted: round.rootSubmitted,
    numInputs: Number(round.numInputs),
    tally: tally ? [...tally] : undefined,
    aztec,
  }
}

/** A poll for the landing page, read from Ethereum alone. */
export async function loadPilotSummary(path: PilotPath, id: bigint): Promise<PilotPoll> {
  const board = (path === 'list' ? MEMBERS : GATES)?.board
  if (!board) throw new Error('This site has no such polls.')
  const call = { address: board, functionName: 'getPoll', args: [id] } as const
  const poll = path === 'list' ? await pilotClient.readContract({ ...call, abi: crispSignalMembersAbi }) : await pilotClient.readContract({ ...call, abi: crispSignalGatedAbi })
  return loadPilotPoll(path, board, id, poll, false)
}

export const pilotPollKey = (path: PilotPath, id: bigint | undefined) => ['pilot-poll', path, id?.toString()]

export const usePilotPoll = <P extends PilotPoll>(path: PilotPath, id: bigint | undefined, load: (id: bigint) => Promise<P>) =>
  useQuery({
    queryKey: pilotPollKey(path, id),
    queryFn: () => load(id!),
    enabled: id !== undefined,
    retry: (failures, error) => !isUnknownPoll(error) && failures < 2,
    refetchInterval: (query) => (isUnknownPoll(query.state.error) ? false : 20_000),
  })
