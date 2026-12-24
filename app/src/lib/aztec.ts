import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client'
import type * as SdkModule from '@crisp-e3/aztec'
import type * as CrispSdkModule from '@crisp-e3/sdk'
import type * as PassportModule from '@crisp-e3/aztec/passport'
import type { DeployedCrispAztec } from './register'
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses'
import type { AztecSession, InputCommitted, MemberRegistered, RoundClosed, RoundOpened, KeyPublished, WithOrigin } from '@crisp-e3/aztec'
import { useQuery } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { getAddress, hexToBigInt, isAddress, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'
import { AZTEC_NODE_URL, BOARD_ADDRESS, CRISP_SERVER_URL, PINNED_DEPLOYMENT } from '../config'
import { assertPinnedAztecContract, assertPinnedProgram } from './deployment'
import { crispAztecProgramAbi, crispSignalAztecAbi } from './abi'
import { publicClient } from './chain'
import { ACCOUNT_KEY, slotKeyKey } from './backup'
import { registeredIn } from './census'
import { nameNonErrorRejections } from './pxeErrors'
import type { EmbeddedWallet } from '@aztec-labs/wallets/embedded'
import type { FeeSetup, TicketRequest } from './fee'
import type { HeldTicket } from './heldTicket'
import { unpackCircuitsVersion } from './zkpassport'

/*
 * Everything that talks to Aztec. The Aztec stack (PXE, wallet, prover, the contract artifact) is several MB of
 * JavaScript and wasm, so it is imported dynamically: the poll list and the poll page load without it, and only
 * reading a round's logs, registering or casting pull it in.
 */

export type { AztecSession, DeployedCrispAztec }
export type CrispAztec = DeployedCrispAztec

let sdkPromise: Promise<typeof SdkModule> | undefined
/** Dynamic on purpose: keeps the Aztec stack out of the initial bundle. */
export const loadSdk = () => (sdkPromise ??= import('@crisp-e3/aztec'))

let passportPromise: Promise<typeof PassportModule> | undefined
/** The ZKPassport round client (`CrispAztec`, `nationalityCommitment`): the only entry that loads `@zkpassport/*`. */
export const loadPassportSdk = () => (passportPromise ??= import('@crisp-e3/aztec/passport'))

let crispSdkPromise: Promise<typeof CrispSdkModule> | undefined
/** The CRISP SDK (encryption, the base proofs, bb.js), dynamic for the same reason: only the poll page's voting flows need it. */
export const loadCrispSdk = () => (crispSdkPromise ??= import('@crisp-e3/sdk'))

// ---------------------------------------------------------------------------------------------------------------
// Deployment, resolved from L1: the board names the CRISP program, and the program names its Aztec contract.
// ---------------------------------------------------------------------------------------------------------------

export type Deployment = {
  program: Address
  interfold: Address
  /** The `crisp_aztec` contract, 32 bytes hex. */
  aztecContract: Hex
}

let deploymentPromise: Promise<Deployment> | undefined

/** The L1 program the board requests rounds from, and the Aztec contract that program is wired to (both equal the build's pins on mainnet). */
export function loadDeployment(): Promise<Deployment> {
  deploymentPromise ??= (async () => {
    const program = await publicClient.readContract({ address: BOARD_ADDRESS, abi: crispSignalAztecAbi, functionName: 'CRISP_PROGRAM' })
    assertPinnedProgram(program, PINNED_DEPLOYMENT)
    const [interfold, l2Program] = await Promise.all([
      publicClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'interfold' }),
      publicClient.readContract({ address: program, abi: crispAztecProgramAbi, functionName: 'l2Program' }),
    ])
    if (hexToBigInt(l2Program) === 0n) throw new Error('The CRISP program on Ethereum is not wired to an Aztec contract yet.')
    assertPinnedAztecContract(l2Program, PINNED_DEPLOYMENT)
    return { program, interfold, aztecContract: l2Program }
  })()
  deploymentPromise.catch(() => (deploymentPromise = undefined))
  return deploymentPromise
}

export const useDeployment = () => useQuery({ queryKey: ['deployment'], queryFn: loadDeployment, staleTime: Infinity })

// ---------------------------------------------------------------------------------------------------------------
// Reading a round from Aztec's public logs (no wallet involved)
// ---------------------------------------------------------------------------------------------------------------

let nodePromise: Promise<AztecNode> | undefined
export function getNode(): Promise<AztecNode> {
  // Dynamic on purpose: keeps the Aztec stack out of the initial bundle.
  nodePromise ??= import('@aztec-labs/aztec.js/node').then(({ createAztecNodeClient }) => createAztecNodeClient(AZTEC_NODE_URL))
  return nodePromise
}

/** The public logs of the `crisp_aztec` contract, by kind, with the block each was emitted in. */
export type RoundLogs = {
  RoundOpened: WithOrigin<RoundOpened>[]
  KeyPublished: WithOrigin<KeyPublished>[]
  MemberRegistered: WithOrigin<MemberRegistered>[]
  InputCommitted: WithOrigin<InputCommitted>[]
  RoundClosed: WithOrigin<RoundClosed>[]
}

/** The log queries are by tag and return every round's, so one fetch serves every poll for a few seconds. */
const LOG_TTL_MS = 8_000
let logsCache: { at: number; value: Promise<RoundLogs> } | undefined

export function loadLogs(): Promise<RoundLogs> {
  if (logsCache && Date.now() - logsCache.at < LOG_TTL_MS) return logsCache.value
  const value = (async () => {
    const [{ readLogs }, node, { aztecContract, interfold }] = await Promise.all([loadSdk(), getNode(), loadDeployment()])
    const { AztecAddress } = await import('@aztec-labs/aztec.js/addresses')
    const contract = AztecAddress.fromStringUnsafe(aztecContract)
    const [opened, keyPublished, registered, inputs, closed] = await Promise.all([
      readLogs(node, contract, 'RoundOpened', interfold),
      readLogs(node, contract, 'KeyPublished', interfold),
      readLogs(node, contract, 'MemberRegistered', interfold),
      readLogs(node, contract, 'InputCommitted', interfold),
      readLogs(node, contract, 'RoundClosed', interfold),
    ])
    return { RoundOpened: opened, KeyPublished: keyPublished, MemberRegistered: registered, InputCommitted: inputs, RoundClosed: closed }
  })()
  logsCache = { at: Date.now(), value }
  value.catch(() => {
    if (logsCache?.value === value) logsCache = undefined
  })
  return value
}

/** The Aztec transactions behind a round's logs, for linking to an explorer. Both lists are in the order of `members` / commit index. */
export type RoundTxs = {
  opened?: string
  keyPublished?: string
  closed?: string
  /** The transaction that registered each census member, parallel to `AztecRound.members`. */
  members: string[]
  /** The transaction of every input (vote, re-vote, mask) committed, by commit index. */
  inputs: string[]
}

export type AztecRound = {
  opened: boolean
  /** The committee key has reached the Aztec contract: ballots can be cast. */
  keyPublished: boolean
  closed: boolean
  /** Census members, registration order. */
  members: Address[]
  inputs: number
  txs: RoundTxs
  logs: RoundLogs
}

export async function loadRound(e3Id: bigint): Promise<AztecRound> {
  const logs = await loadLogs()
  const mine = <T extends { e3Id: bigint }>(list: T[]) => list.filter((log) => log.e3Id === e3Id)
  const registered = mine(logs.MemberRegistered).sort((a, b) => a.censusIndex - b.censusIndex)
  const committed = mine(logs.InputCommitted).sort((a, b) => a.index - b.index)
  const [opened] = mine(logs.RoundOpened)
  const [keyPublished] = mine(logs.KeyPublished)
  const [closed] = mine(logs.RoundClosed)
  return {
    opened: opened !== undefined,
    keyPublished: keyPublished !== undefined,
    closed: closed !== undefined,
    members: registered.map((log) => log.slot),
    inputs: committed.length,
    txs: {
      opened: opened?.origin.txHash,
      keyPublished: keyPublished?.origin.txHash,
      closed: closed?.origin.txHash,
      members: registered.map((log) => log.origin.txHash),
      inputs: committed.map((log) => log.origin.txHash),
    },
    logs,
  }
}

export const invalidateLogs = () => {
  logsCache = undefined
}

/** Which of `slots` are in a poll's census (a slot is an EVM address and the census is public), from the contract's public logs; `undefined` when they cannot be read in time (`census.ts`). */
export const registeredSlots = (e3Id: bigint, slots: Address[]) => registeredIn(async () => (await loadRound(e3Id)).members, slots)

// ---------------------------------------------------------------------------------------------------------------
// Browser-persisted secrets: one EVM "slot" key per poll. No Aztec account is kept: every transaction is sent from a fresh one.
// ---------------------------------------------------------------------------------------------------------------


/**
 * The voter's slot: an EVM key made for one poll and kept in this browser. It is registered in the poll's census (never
 * linked to the Aztec account or the document) and signs the ballot. Lose the key and the registration cannot vote.
 */
export const slotKeys = {
  get: (e3Id: bigint): Hex | undefined => {
    const stored = localStorage.getItem(slotKeyKey(e3Id))
    return stored && /^0x[0-9a-fA-F]{64}$/.test(stored) ? (stored as Hex) : undefined
  },
  /** Makes and stores the poll's key before anything is registered with it, so a crash cannot orphan a registration. */
  getOrCreate: (e3Id: bigint): Hex => {
    const existing = slotKeys.get(e3Id)
    if (existing) return existing
    const key = generatePrivateKey()
    localStorage.setItem(slotKeyKey(e3Id), key)
    return key
  },
  address: (key: Hex): Address => privateKeyToAddress(key),
}

// ---------------------------------------------------------------------------------------------------------------
// The Aztec session: an embedded wallet proving client-side, fees paid by the SponsoredFPC (testnet without a CrispFpc) or the CrispFpc (mainnet, or a testnet with one set; `fee.ts`).
// Reads use a throwaway account made for this page; every sponsored transaction is sent from a fresh one (`createTransactionAccount`).
// ---------------------------------------------------------------------------------------------------------------

/** The part of the engine start (session, account, contract) that is running, and since when; `undefined` when none is. */
export type EngineStep = { label: string; since: number }
let engineStep: EngineStep | undefined
const engineListeners = new Set<() => void>()
function setEngineStep(label: string | undefined) {
  engineStep = label === undefined ? undefined : { label, since: Date.now() }
  engineListeners.forEach((listener) => listener())
}
/** The step the Aztec engine is on while it starts: it starts when the app opens, and the registration flow shows it while it waits. */
export const useEngineStep = () =>
  useSyncExternalStore(
    (listener) => (engineListeners.add(listener), () => void engineListeners.delete(listener)),
    () => engineStep,
  )

let sessionPromise: Promise<AztecSession> | undefined

/** The fee arrangement of each session; the session's own `fee` is only a guard when an FPC pays (see `sessionFee`). */
const feeSetups = new WeakMap<AztecSession, FeeSetup>()

/**
 * One wallet per page: `connectAztec` of the SDK. Its `address` is a throwaway account made for this page, used for reads only
 * (simulating views) and never kept: no Aztec account is stored in this browser. Transactions are sent from accounts of their own
 * (`createTransactionAccount`). The accounts are initializerless: nothing is deployed and nothing is paid.
 * Transactions are proved in the browser (`proverEnabled`); a public network rejects unproven ones.
 */
export function getSession(): Promise<AztecSession> {
  sessionPromise ??= createSession()
  sessionPromise.catch(() => (sessionPromise = undefined))
  return sessionPromise
}

/** A fresh account on the wallet: random keys, never stored. */
async function freshAccount(wallet: EmbeddedWallet) {
  const { Fq, Fr } = await import('@aztec-labs/foundation/curves/bn254')
  return wallet.createSchnorrInitializerlessAccount(Fr.random(), Fr.random(), Fq.random())
}

async function createSession(): Promise<AztecSession> {
  setEngineStep('Starting the Aztec engine')
  const [{ createAztecNodeClient }, { EmbeddedWallet }, { openTmpStore }, { connectFee, sessionFee }] = await Promise.all([
    import('@aztec-labs/aztec.js/node'),
    import('@aztec-labs/wallets/embedded'),
    import('@aztec-labs/kv-store/sqlite-opfs'),
    import('./fee'),
  ])

  const node = createAztecNodeClient(AZTEC_NODE_URL)
  // `ephemeral` covers only the wallet DB: in the browser the PXE still opens the origin's persistent OPFS store, which
  // one tab at a time may hold, so a second tab of the app could not create a session. An in-memory store per page.
  setEngineStep('Opening the wallet store')
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: true, store: await openTmpStore(true) } })
  nameNonErrorRejections(wallet)
  try {
    // An earlier version kept one persistent account here; nothing uses it any more.
    localStorage.removeItem(ACCOUNT_KEY)
    setEngineStep('Creating your Aztec account')
    const reader = await freshAccount(wallet)
    const setup = await connectFee(wallet, node, reader.address)

    const session: AztecSession = {
      node,
      wallet,
      address: reader.address,
      fee: sessionFee(setup),
      nextFee: async () => session.fee,
      rollupVersion: await node.getVersion(),
      l1ChainId: await node.getChainId(),
      stop: () => wallet.stop(),
    }
    feeSetups.set(session, setup)
    return session
  } catch (error) {
    await wallet.stop()
    throw error
  }
}

/**
 * The account of ONE sponsored transaction: made fresh, before the transaction (a registration's ZKPassport proof is bound to its
 * address, so it is needed before the proof is asked for), and used for that transaction only. A cast is authorized by the slot's
 * key, a registration binds its sender only inside the transaction, so nothing ties the account to the voter or to another
 * transaction: not the fee ticket (asked for this account alone), not the address. It is never stored or logged.
 */
export type TransactionAccount = {
  address: AztecAddress
  /**
   * The ticket of this account's transaction, kept so that a retry (the same account, the same proof) reuses it while it lives: the
   * server issues one ticket at a time per credential and answers 429 "still valid" to a second request. Clear `held.ticket` when the
   * chain says it was spent (`isTicketSpent`).
   */
  held: HeldTicket
  /**
   * The poll contract as this account sends it, and `pay`: asks the CRISP server for this transaction's ticket (for `request` and this
   * account only) and arms the client with it. Call `pay` once, when the credential exists and BEFORE the transaction is built: the
   * ticket fixes the gas limits the transaction declares, and the same ticket pays its simulation and its send.
   */
  transaction: () => { client: DeployedCrispAztec; pay: (request: TicketRequest) => Promise<void> }
}

export async function createTransactionAccount(): Promise<TransactionAccount> {
  const [session, base, { feeForTransaction, sessionFee }] = await Promise.all([getSession(), getClient(), import('./fee')])
  const account = await freshAccount(session.wallet)
  const setup = feeSetups.get(session)!
  const held: HeldTicket = {}
  return {
    address: account.address,
    held,
    transaction: () => {
      // The client keeps this session object: `pay` sets its `fee` before anything is sent (until then it is the setup's guard).
      const sender: AztecSession = { ...session, address: account.address, fee: sessionFee(setup), nextFee: async () => sender.fee }
      return {
        client: base.withSession(sender),
        pay: async (request) => {
          sender.fee = await feeForTransaction(setup, account.address, request, held)
        },
      }
    },
  }
}

/**
 * The page's session as sent by a fresh account: what one transaction of a testnet pilot is sent from (`castInput.ts`, `gatedVote.ts`). The CRISP
 * servers of the pilots issue no fee tickets, so Aztec's SponsoredFPC pays, also on a testnet build whose other polls use a CrispFpc.
 */
export async function transactionSession(): Promise<AztecSession> {
  const [session, { connectFee, sessionFee }] = await Promise.all([getSession(), import('./fee')])
  const { address } = await freshAccount(session.wallet)
  const setup = await connectFee(session.wallet, session.node, address, { ticketUrl: '' })
  const sender: AztecSession = { ...session, address, fee: sessionFee(setup), nextFee: async () => sender.fee }
  return sender
}

let clientPromise: Promise<DeployedCrispAztec> | undefined

/** The `crisp_aztec` contract as a voter's session calls it. */
export function getClient(): Promise<CrispAztec> {
  clientPromise ??= (async () => {
    const [{ connectCrispAztec }, session, { aztecContract }] = await Promise.all([import('./register'), getSession(), loadDeployment()])
    setEngineStep('Connecting to the poll contract')
    return connectCrispAztec(session, aztecContract)
  })()
  clientPromise.then(
    () => setEngineStep(undefined),
    () => {
      clientPromise = undefined
      setEngineStep(undefined)
    },
  )
  return clientPromise
}

// ---------------------------------------------------------------------------------------------------------------
// The CRISP server in Aztec mode
// ---------------------------------------------------------------------------------------------------------------

/** What the server is wired to; the voter relies on it for the availability signer, so it is checked against L1 (and, on mainnet, the build's pins). */
export async function loadServerConfig() {
  const [{ getRemoteInputConfig }, deployment] = await Promise.all([loadSdk(), loadDeployment()])
  const config = await getRemoteInputConfig(CRISP_SERVER_URL)
  if (config.kind !== 'aztec') throw new Error(`The CRISP server at ${CRISP_SERVER_URL} runs rounds of kind "${config.kind}", not Aztec.`)
  if (!isAddress(config.program) || getAddress(config.program) !== deployment.program) {
    throw new Error(`The CRISP server serves program ${config.program}, but this app's board requests rounds from ${deployment.program}.`)
  }
  if (hexToBigInt(config.aztec_contract) !== hexToBigInt(deployment.aztecContract)) {
    throw new Error('The CRISP server is wired to a different Aztec contract than the CRISP program on Ethereum.')
  }
  return config
}

/** What the contract verifies registrations against: the ZKPassport circuits release and the proof validity window. */
export type ZkPassportRequirements = { circuitsVersion: string; validitySeconds: number }

export async function loadZkPassportRequirements(client: CrispAztec): Promise<ZkPassportRequirements> {
  const { result } = await client.contract.methods.get_config().simulate({ from: client.session.address })
  const config = result as { zkpassport_version: bigint | { toBigInt(): bigint }; zkpassport_validity_period: bigint }
  const packed = typeof config.zkpassport_version === 'bigint' ? config.zkpassport_version : config.zkpassport_version.toBigInt()
  return { circuitsVersion: unpackCircuitsVersion(packed), validitySeconds: Number(config.zkpassport_validity_period) }
}
