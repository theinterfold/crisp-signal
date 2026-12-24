import { useQuery } from '@tanstack/react-query'
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, decodeAbiParameters, type Address } from 'viem'
import { BOARD_ADDRESS, FEATURED_POLLS, INTERFOLD_ADDRESS, IS_MAINNET, PINNED_DEPLOYMENT } from '../config'
import { assertPinnedProgram } from './deployment'
import { crispAztecProgramAbi, crispSignalAztecAbi, E3Stage, interfoldAbi } from './abi'
import { loadPassportSdk, loadRound, type RoundTxs } from './aztec'
import { publicClient } from './chain'
import type { PilotPoll } from './pilot'

/** ZKPassport nationality rule of a poll: any nationality, only the listed countries, or all but the listed countries. */
export const NationalityMode = { None: 0, In: 1, Out: 2 } as const
export type NationalityMode = (typeof NationalityMode)[keyof typeof NationalityMode]

/**
 * A poll's eligibility rules: the E3's custom parameters, which are what the CRISP program validated and announced in
 * its `RoundRules` event, and what the Aztec contract enforces.
 */
export type PollRules = {
  /** Minimum age voters prove; 0 for none. */
  minAge: number
  /** ZKPassport mock documents are accepted (testing only). */
  allowMockDocuments: boolean
  nationalityMode: NationalityMode
  /** ICAO alpha-3 codes, in the order the rule was committed to. */
  countries: string[]
  /** With a nationality rule: ZKPassport's commitment to `countries`, which the app recomputes. Otherwise 0. */
  nationalityCommitment: bigint
}

/** `abi.encode(numOptions, credits, minAge, allowMockDocuments, nationalityMode, countries, nationalityCommitment)`. */
export function decodeRules(customParams: `0x${string}`): { numOptions: number; rules: PollRules } {
  const [numOptions, , minAge, allowMockDocuments, nationalityMode, countries, nationalityCommitment] = decodeAbiParameters(
    [
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'bool' },
      { type: 'uint8' },
      { type: 'string[]' },
      { type: 'uint256' },
    ],
    customParams,
  )
  if (nationalityMode > NationalityMode.Out) throw new Error(`Unknown nationality mode ${nationalityMode}.`)
  return {
    numOptions: Number(numOptions),
    rules: {
      minAge: Number(minAge),
      allowMockDocuments,
      nationalityMode: nationalityMode as NationalityMode,
      countries: [...countries],
      nationalityCommitment,
    },
  }
}

let boardMockRead: Promise<boolean> | undefined

/**
 * Whether the board accepts polls for ZKPassport mock documents: its immutable `ALLOW_MOCK_DOCUMENTS()`, the one source of truth for
 * the create page (which offers the option) and for the checks of a poll. A board deployed before the flag existed (the Sepolia one)
 * has no such function and allows them; on mainnet no board without the flag counts as allowing them.
 */
export function boardAllowsMockDocuments(): Promise<boolean> {
  boardMockRead ??= publicClient.readContract({ address: BOARD_ADDRESS, abi: crispSignalAztecAbi, functionName: 'ALLOW_MOCK_DOCUMENTS' }).catch((error: unknown) => {
    if (error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError)) {
      return !IS_MAINNET
    }
    boardMockRead = undefined
    throw error
  })
  return boardMockRead
}

/** False until the board answers: the mock option is never shown on a guess. */
export const useBoardAllowsMockDocuments = (): boolean =>
  useQuery({ queryKey: ['board-allows-mock', BOARD_ADDRESS], queryFn: boardAllowsMockDocuments, staleTime: Infinity }).data ?? false

/**
 * What the round on Aztec says a poll's eligibility is (the contract stored it from the ROUND message of Ethereum), which is what
 * enforces every registration: the rules registration asks ZKPassport for. They must be the ones Ethereum announced and the page
 * shows; the lists of countries are only on Ethereum, and the commitment ties them to the Aztec round.
 */
export function rulesOfAztecRound(
  announced: PollRules,
  round: { minAge: bigint; allowMockDocuments: boolean; nationalityMode: number; nationalityCommitment: bigint },
): PollRules {
  const rules: PollRules = {
    ...announced,
    minAge: Number(round.minAge),
    allowMockDocuments: round.allowMockDocuments,
    nationalityMode: round.nationalityMode as NationalityMode,
    nationalityCommitment: round.nationalityCommitment,
  }
  if (
    rules.minAge !== announced.minAge ||
    rules.allowMockDocuments !== announced.allowMockDocuments ||
    rules.nationalityMode !== announced.nationalityMode ||
    rules.nationalityCommitment !== announced.nationalityCommitment
  ) {
    throw new Error('The eligibility rules of this poll on Aztec differ from the ones announced on Ethereum. Do not register for this poll.')
  }
  return rules
}

/**
 * Whether a poll's nationality rule is what it says. The contract verifies proofs against a ZKPassport commitment to the country
 * list, which Ethereum cannot recompute: a creator could name a list and commit to another. So the app recomputes the commitment
 * from the announced list and refuses a poll that does not match.
 * (A wrong commitment can only make the poll unregistrable, but the page should say so before a voter proves anything.)
 */
export async function checkRules(rules: PollRules): Promise<{ ok: true } | { ok: false; reason: string }> {
  // A board that refuses mock documents cannot create such a poll; should one appear anyway, no voter registers for it.
  if (rules.allowMockDocuments && !(await boardAllowsMockDocuments())) {
    return { ok: false, reason: 'The poll accepts test documents, which this network does not allow.' }
  }
  if (rules.nationalityMode === NationalityMode.None) {
    return rules.nationalityCommitment === 0n
      ? { ok: true }
      : { ok: false, reason: 'The poll carries a nationality commitment it does not use.' }
  }
  const { nationalityCommitment } = await loadPassportSdk()
  const expected = await nationalityCommitment(rules.nationalityMode, rules.countries)
  return expected === rules.nationalityCommitment
    ? { ok: true }
    : { ok: false, reason: "The poll's nationality commitment does not match its country list, so ZKPassport proofs for this list cannot be registered." }
}

/** What Aztec's public logs say about a poll's round. Undefined on a poll while the node cannot be read. */
export type AztecStatus = {
  /** The Inbox ROUND message was consumed: the round exists on Aztec. */
  opened: boolean
  /** The committee key reached Aztec: ballots can be cast. */
  keyPublished: boolean
  /** `close_round` ran: the input root is on its way to Ethereum. */
  closed: boolean
  /** Census members, in registration order: the slot addresses registered with ZKPassport proofs. */
  members: Address[]
  /** Inputs committed on Aztec: votes, re-votes and masks. */
  inputs: number
  /** The Aztec transactions of the round's lifecycle logs, for explorer links. */
  txs: RoundTxs
}

export type Poll = {
  id: bigint
  e3Id: bigint
  creator: Address
  createdAt: number
  metadataCid: string
  program: Address
  /** The BFV parameter set, which picks the circuits ballots are proved with. */
  paramSet: number
  stage: E3Stage
  /** Unix seconds. */
  opensAt: number
  /** Unix seconds: Aztec refuses new ballots from here on. */
  closesAt: number
  numOptions: number
  rules: PollRules
  /** The input root reached Ethereum (after the Aztec epoch proof): compute can start. */
  rootSubmitted: boolean
  /** Inputs the program counted on Aztec when it delivered the root (votes, re-votes and masks); 0 until then. */
  numInputs: number
  aztec?: AztecStatus
  /** One total per option, once the committee has decrypted the tally. */
  tally?: bigint[]
}

/** A poll as the landing page shows it. */
export type FeaturedPoll = (Poll & { path: 'poll' }) | PilotPoll

type BoardPoll = {
  e3Id: bigint
  creator: Address
  feeToken: Address
  createdAt: bigint
  metadataCid: string
}

/** The poll is still readable from Ethereum alone when the Aztec node is down. */
async function loadAztecStatus(e3Id: bigint): Promise<AztecStatus | undefined> {
  try {
    const { opened, keyPublished, closed, members, inputs, txs } = await loadRound(e3Id)
    return { opened, keyPublished, closed, members, inputs, txs }
  } catch (error) {
    console.warn('Could not read the poll from Aztec', error)
    return undefined
  }
}

/** Every read is typed by its ABI; the client batches concurrent reads into multicalls. */
async function hydrateOne(id: bigint, p: BoardPoll, withAztec: boolean): Promise<Poll> {
  const [stage, e3] = await Promise.all([
    publicClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3Stage', args: [p.e3Id] }),
    publicClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3', args: [p.e3Id] }),
  ])
  const program = e3.e3Program
  assertPinnedProgram(program, PINNED_DEPLOYMENT)
  const { numOptions, rules } = decodeRules(e3.customParams)
  const [round, tally, aztec] = await Promise.all([
    publicClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'getRound', args: [p.e3Id] }),
    stage === E3Stage.Complete
      ? publicClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'decodeTally', args: [p.e3Id] })
      : undefined,
    withAztec ? loadAztecStatus(p.e3Id) : undefined,
  ])
  return {
    id,
    e3Id: p.e3Id,
    creator: p.creator,
    createdAt: Number(p.createdAt),
    metadataCid: p.metadataCid,
    program,
    paramSet: e3.paramSet,
    stage,
    opensAt: Number(e3.inputWindow[0]),
    closesAt: Number(e3.inputWindow[1]),
    numOptions,
    rules,
    rootSubmitted: round.rootSubmitted,
    numInputs: Number(round.numInputs),
    aztec,
    tally: tally ? [...tally] : undefined,
  }
}

const PAGE_SIZE = 50

/**
 * Every poll, newest first, read a page of the board at a time: the vote panel names a board's polls by number from it. It reads
 * Ethereum only, so it loads without the Aztec stack. (Each poll costs a few reads: if the board grows to thousands of polls, read
 * only the numbers it needs.)
 */
export async function loadPolls(): Promise<Poll[]> {
  let before = await publicClient.readContract({ address: BOARD_ADDRESS, abi: crispSignalAztecAbi, functionName: 'pollCount' })
  const polls: Promise<Poll>[] = []
  while (before > 0n) {
    const [ids, page] = await publicClient.readContract({
      address: BOARD_ADDRESS,
      abi: crispSignalAztecAbi,
      functionName: 'getPolls',
      args: [before, BigInt(PAGE_SIZE)],
    })
    if (page.length === 0) break
    page.forEach((p, i) => polls.push(hydrateOne(ids[i], p, false)))
    before = ids[ids.length - 1]
  }
  return Promise.all(polls)
}

export async function loadPoll(id: bigint): Promise<Poll> {
  const poll = await publicClient.readContract({
    address: BOARD_ADDRESS,
    abi: crispSignalAztecAbi,
    functionName: 'getPoll',
    args: [id],
  })
  return hydrateOne(id, poll, true)
}

/** The check of {@link checkRules}, once per poll; unavailable while the Aztec SDK cannot load. */
export const useRulesCheck = (poll: Pick<Poll, 'e3Id' | 'rules'>) =>
  useQuery({ queryKey: ['rules-check', poll.e3Id.toString()], queryFn: () => checkRules(poll.rules), staleTime: Infinity })

/**
 * The featured polls (`FEATURED_POLLS`), in the configured order. Ethereum reads only, like {@link loadPolls}. An
 * id the board does not have (its `getPoll` reverts) is left out and logged, so one mistyped id does not empty the landing page; any
 * other failure fails the load, so the page reports it instead of showing no polls.
 */
export async function loadFeaturedPolls(): Promise<FeaturedPoll[]> {
  const settled = await Promise.allSettled(
    FEATURED_POLLS.map(async ({ path, id }): Promise<FeaturedPoll> => {
      // Tested on the variable itself, so a mainnet build drops the pilots.
      if (import.meta.env.VITE_NETWORK !== 'mainnet' && path !== 'poll') return (await import('./pilot')).loadPilotSummary(path, id)
      const poll = await publicClient.readContract({ address: BOARD_ADDRESS, abi: crispSignalAztecAbi, functionName: 'getPoll', args: [id] })
      return { ...(await hydrateOne(id, poll, false)), path: 'poll' }
    }),
  )
  return settled.flatMap((result, i) => {
    if (result.status === 'fulfilled') return [result.value]
    if (!isUnknownPoll(result.reason)) throw result.reason
    console.warn(`Featured poll ${FEATURED_POLLS[i].path}/${FEATURED_POLLS[i].id} is not on the board`, result.reason)
    return []
  })
}

/**
 * The board refused the id: it has no such poll. `getPoll` reverts only with `UnknownPoll`, which some RPC endpoints pass on without
 * its data, so a revert with no data and no reason counts too. An RPC or network failure is not a revert and does not.
 */
export const isUnknownPoll = (error: unknown) =>
  error instanceof BaseError &&
  error.walk((e) => e instanceof ContractFunctionRevertedError && (e.data?.errorName === 'UnknownPoll' || (e.data === undefined && e.reason === undefined))) !== null

export const usePolls = () => useQuery({ queryKey: ['polls'], queryFn: () => loadPolls(), refetchInterval: 30_000 })

/** Under `['polls']`, so whatever refreshes the poll list refreshes these too. */
export const useFeaturedPolls = () => useQuery({ queryKey: ['polls', 'featured'], queryFn: loadFeaturedPolls, refetchInterval: 30_000 })

export const usePoll = (id: bigint | undefined) =>
  useQuery({
    queryKey: ['poll', id?.toString()],
    queryFn: () => loadPoll(id!),
    enabled: id !== undefined,
    // An id the board does not have stays unknown: no retry, and no re-reading every 15 s.
    retry: (failures, error) => !isUnknownPoll(error) && failures < 1,
    refetchInterval: (query) => (isUnknownPoll(query.state.error) ? false : 15_000),
  })
