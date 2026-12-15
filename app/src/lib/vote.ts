import type { ProofStage, SlotHead } from '@crisp-e3/sdk'
import type { CastArguments, Census, InputAttestation } from '@crisp-e3/aztec'
import type { CompressedProofResult, CrispAztec } from '@crisp-e3/aztec/passport'
import { bytesToHex, hexToBytes, keccak256, recoverAddress, type Address, type Hex } from 'viem'
import { sign } from 'viem/accounts'
import { CHAIN, CRISP_SERVER_URL, INTERFOLD_ADDRESS, RPC_URL } from '../config'
import { interfoldAbi } from './abi'
import { getClient, invalidateLogs, loadCrispSdk, loadDeployment, loadSdk, loadServerConfig, slotKeys } from './aztec'
import { stagingCounterKey } from './backup'
import { ensureCircuits, releaseBallotProver } from './circuits'
import { publicClient } from './chain'
import { findLanded, retryLostRace, stageWithRetries } from './stagingRetry'
import { warmUp } from './warmup'

export type VoteStep = 'connecting' | 'encrypting' | 'proving' | 'pass' | 'staging' | 'sending' | 'done'

export type VoteProgress = { step: VoteStep; detail?: string; proofStage?: ProofStage; proofIndex?: number; proofTotal?: number }

/** The committee key from the CRISP server, accepted only if it matches the on-chain commitment. */
async function committeeKey(e3Id: bigint, commitment: Hex): Promise<Uint8Array> {
  const { CrispSDK, getRoundBfvParams, isCommitteeKeyAuthentic } = await loadCrispSdk()
  const server = new CrispSDK(CRISP_SERVER_URL)
  const [publicKey, params] = await Promise.all([
    server.getRoundPublicKey(e3Id),
    getRoundBfvParams({ interfoldAddress: INTERFOLD_ADDRESS, e3Id, chainId: CHAIN.id, rpcUrl: RPC_URL }),
  ])
  // Encrypting to an unverified key would let whoever served it read the ballot.
  if (!isCommitteeKeyAuthentic(publicKey, commitment, params)) {
    throw new Error("The committee key the server returned does not match the poll's on-chain commitment.")
  }
  return publicKey
}

// ---------------------------------------------------------------------------------------------------------------
// Ciphertexts this browser staged. A re-vote extends the slot's head, whose bytes only the voter (and, once an Aztec epoch
// is proven, the server) holds: keeping them here lets a voter change their vote straight away.
// ---------------------------------------------------------------------------------------------------------------

const ciphertextKey = (e3Id: bigint, hash: Hex) => `crisp-signal:ciphertext:v1:${e3Id}:${hash}`

export const ciphertexts = {
  get: (e3Id: bigint, hash: Hex): Uint8Array | undefined => {
    const stored = localStorage.getItem(ciphertextKey(e3Id, hash))
    return stored ? hexToBytes(stored as Hex) : undefined
  },
  set: (e3Id: bigint, ciphertext: Uint8Array) => {
    const hash = keccak256(ciphertext)
    try {
      localStorage.setItem(ciphertextKey(e3Id, hash), bytesToHex(ciphertext))
    } catch (error) {
      // A full storage only costs the shortcut: the server can serve the head once its epoch is proven.
      console.warn('Could not keep the ciphertext for re-votes', error)
    }
  },
}

/**
 * The entry that holds `slot`: the end of its chain of committed inputs, read from Aztec's public logs (which show an input the
 * moment its block exists), with its bytes from this browser or, failing that, from the server. A new input has to name this entry
 * as its parent or the tally drops it, so a head that cannot be resolved is an error, never an empty slot.
 */
async function slotLogs(client: CrispAztec, e3Id: bigint, slot: Address) {
  const { slotHeadIndex } = await loadCrispSdk()
  const logs = (await client.logs('InputCommitted', { e3Id })).filter((log) => log.slot.toLowerCase() === slot.toLowerCase())
  const index = await slotHeadIndex(
    logs.map((log) => ({ index: log.index, slot: log.slot, parentIndexPlusOne: log.parentIndexPlusOne })),
    slot,
    () => true,
  )
  return { logs, index }
}

async function resolveHead(client: CrispAztec, e3Id: bigint, slot: Address): Promise<SlotHead | undefined> {
  const { CrispSDK } = await loadCrispSdk()
  const { logs, index } = await slotLogs(client, e3Id, slot)
  if (index === undefined) return undefined
  const entry = logs.find((log) => log.index === index)!

  const local = ciphertexts.get(e3Id, entry.encryptedVoteHash)
  if (local && keccak256(local) === entry.encryptedVoteHash) return { ciphertext: local, index }

  const head = await new CrispSDK(CRISP_SERVER_URL).getPreviousCiphertext(e3Id, slot)
  if (!head || head.index !== index || keccak256(head.ciphertext) !== entry.encryptedVoteHash) {
    throw new Error(
      "This slot's latest ballot is on Aztec, but the CRISP server cannot serve it yet: it reads Aztec once an epoch is proven, " +
        'about one to two hours after the ballot. Try again later.',
    )
  }
  return head
}

// ---------------------------------------------------------------------------------------------------------------
// Staging passes: each slot key may stage `staging_max_requests` ciphertexts a round (votes and masks together), each under a
// counter the server accepts once, so the counter is kept here and consumed before staging: a refused or lost staging used its.
// The counters are part of the backup (`backup.ts`), so a restored browser does not start again from zero.
// ---------------------------------------------------------------------------------------------------------------

const outOfPasses = (max: number) => new Error(`This slot has used all ${max} ballots and masks the CRISP server accepts from one voter in a poll.`)

const stagingCounter = {
  /** Passes this browser has taken for the poll; also what the server counts at most. */
  used: (e3Id: bigint): number => {
    const used = Number(localStorage.getItem(stagingCounterKey(e3Id)) ?? 0)
    if (!Number.isInteger(used) || used < 0) throw new Error('The staging counter in this browser is corrupt.')
    return used
  },
  /** Takes the next counter. */
  next: (e3Id: bigint, maxRequests: number): number => {
    const used = stagingCounter.used(e3Id)
    if (used >= maxRequests) throw outOfPasses(maxRequests)
    localStorage.setItem(stagingCounterKey(e3Id), String(used + 1))
    return used
  },
}

// ---------------------------------------------------------------------------------------------------------------
// Casting
// ---------------------------------------------------------------------------------------------------------------

// Public inputs of the ballot (crisp) proof, in the order the circuit declares them (`buildCast` of `@crisp-e3/aztec`).
const PI = { PREV_COMMITMENT: 0, CENSUS_ROOT: 4, CT_COMMITMENT: 7 } as const

const toBigints = (fields: string[]): bigint[] => fields.map((field) => BigInt(field))

/** A 64-byte `r ‖ s` signature carries no recovery id, so try both parities. */
async function isSignedBy(digest: Hex, compact: Hex, signer: Address): Promise<boolean> {
  if (hexToBytes(compact).length !== 64) throw new Error('The attestation signature must be 64 bytes (r ‖ s)')
  for (const v of ['1b', '1c']) {
    const recovered = await recoverAddress({ hash: digest, signature: `${compact}${v}` })
    if (recovered.toLowerCase() === signer.toLowerCase()) return true
  }
  return false
}

type BuildCastArgs = {
  client: CrispAztec
  e3Id: bigint
  /** The poll's BFV parameter set: it names the circuits the ballot is proved with (`ensureCircuits`). */
  paramSet: number
  slot: Address
  credits: bigint
  numOptions: number
  census: Census
  committeePublicKey: Uint8Array
  availabilitySigner: Address
  program: Address
  head: SlotHead | undefined
  /** The voter's OWN slot key signs the staging pass, for a vote and a mask alike (a mask names another slot, `slot`). */
  staging: { signer: Hex; maxRequests: number; nextCounter: () => number }
  /**
   * The census the staging pass proves membership of, read again from Aztec after the server named the pass's root superseded. Never
   * older than `census` (the one the mask target was picked from, see `fetchCensus`).
   */
  refreshCensus: () => Promise<Census>
  /** Omit for a mask. */
  vote?: { option: number; signer: Hex }
  onProgress: (progress: VoteProgress) => void
}

/**
 * `cast` accepts only proofs whose verification keys hash to the two values the contract was deployed with, one pair per BFV preset
 * (`Config.{encryption,crisp}_vk_hash`). A poll whose preset does not match its Aztec deployment is found here, with the proofs just made,
 * not after staging (which spends a pass) and the transaction.
 */
async function assertDeployedForPreset(client: CrispAztec, proofs: { encryption: { vkHash: string }; crisp: { vkHash: string } }) {
  const { result } = await client.contract.methods.get_config().simulate({ from: client.session.address })
  const deployed = result as { encryption_vk_hash: bigint | string; crisp_vk_hash: bigint | string }
  if (BigInt(deployed.encryption_vk_hash) !== BigInt(proofs.encryption.vkHash) || BigInt(deployed.crisp_vk_hash) !== BigInt(proofs.crisp.vkHash)) {
    throw new Error(
      "The circuits this poll's parameter set is proved with are not the ones its Aztec contract was deployed for, so the contract would reject the ballot. Nothing was staged or sent.",
    )
  }
}

/**
 * `buildCast` of `@crisp-e3/aztec`, except that the slot head is the caller's (resolved from Aztec's logs, see
 * {@link resolveHead}) instead of whatever the server has indexed so far.
 */
async function buildCast(args: BuildCastArgs): Promise<CastArguments> {
  const [{ availabilityDigest, ballotDigest, buildStagingPass, destroyStagingPassProver, inputId, stageInput }, crisp] = await Promise.all([
    loadSdk(),
    loadCrispSdk(),
  ])
  const { finishBallotBaseProofs, finishMaskBaseProofs, getZeroVote, prepareBallot } = crisp
  const { e3Id, slot, program } = args
  const l1ChainId = CHAIN.id
  const noun = args.vote ? 'ballot' : 'mask'

  args.onProgress({ step: 'encrypting', detail: `Encrypting the ${noun}` })
  const zero = getZeroVote(args.numOptions)
  const vote = args.vote ? zero.map((_, i) => (i === args.vote!.option ? 1 : 0)) : zero
  const inputs = {
    censusMode: 'merkle' as const,
    publicKey: args.committeePublicKey,
    slotAddress: slot,
    isMaskVote: !args.vote,
    numOptions: args.numOptions,
    vote,
    merkleLeaves: args.census.leaves,
    balance: args.credits,
  }
  // The head is a pair: its bytes and the tree index they sit at.
  const prepared = await prepareBallot(args.head ? { ...inputs, previousCiphertext: args.head.ciphertext, previousIndex: args.head.index } : inputs)

  // The digest the contract checks: the voter signs it with the slot's key. A mask carries the same digest and no signature.
  const digest = ballotDigest({ l1ChainId, program, e3Id, slot, ciphertextCommitment: prepared.ctCommitment })
  const proving = `Proving the ${noun} is well-formed`
  // No aggregation: the Aztec contract verifies the two base proofs (the encryption proof and the ballot proof) itself, so
  // the proofs stay in this browser, as private arguments of `cast`.
  const options = {
    onProgress: ({ stage, index, total }: { stage: ProofStage; index: number; total: number }) =>
      args.onProgress({ step: 'proving', detail: proving, proofStage: stage, proofIndex: index, proofTotal: total }),
  }
  args.onProgress({ step: 'proving', detail: proving })
  let result
  try {
    result = args.vote
      ? await finishBallotBaseProofs(prepared, digest, await sign({ hash: digest, privateKey: args.vote.signer, to: 'hex' }), options)
      : await finishMaskBaseProofs(prepared, digest, options)
  } finally {
    // Before the staging pass and the transaction proof make their own WASM instances (see `releaseBallotProver`).
    await releaseBallotProver(args.paramSet)
  }
  await assertDeployedForPreset(args.client, result)

  const pi = result.crisp.publicInputs.map((value) => BigInt(value))
  if (pi.length !== 10) throw new Error(`The ballot proof has ${pi.length} public inputs, expected 10`)
  if (result.encryption.publicInputs.length !== 3) {
    throw new Error('The encryption proof has an unexpected number of public inputs')
  }
  if (pi[PI.CENSUS_ROOT] !== args.census.root) throw new Error('The proof was made against a different census root than the one rebuilt from the logs')
  if (pi[PI.CT_COMMITMENT] !== BigInt(prepared.ctCommitment)) throw new Error('The proof commits to a different ciphertext than the one prepared')

  const encryptedVoteHash = keccak256(bytesToHex(result.encryptedVote))
  const staged = {
    e3Id,
    slot,
    ciphertext: result.encryptedVote,
    ciphertextCommitment: prepared.ctCommitment,
    parentIndexPlusOne: result.parentIndexPlusOne,
  }
  // The pass proves, without saying which, that the sender holds the key of SOME registered slot, so the server's storage cannot be
  // filled by outsiders; its tag limits each slot key to `maxRequests` stagings a round, votes and masks alike. Each pass takes the
  // next counter, and a pass whose tag the server spent has used its own; `stageWithRetries` says what every other refusal costs.
  // Read again just before the first pass: voters may have registered since the census this ballot was proved against.
  let passCensus = args.census
  // Best effort: a node hiccup here must not abort a ballot that is already proved; the pass then uses the census it has.
  const newest = await args.refreshCensus().catch(() => undefined)
  if (newest && newest.leaves.length >= passCensus.leaves.length) passCensus = newest
  const prove = async (counter: number) => {
    args.onProgress({ step: 'pass', detail: `Proving you hold a registered slot, without saying which (a staging pass for the ${noun})` })
    try {
      return await buildStagingPass({
        signer: (hash) => sign({ hash, privateKey: args.staging.signer, to: 'hex' }),
        census: passCensus,
        credits: args.credits,
        request: { l1ChainId, program, ...staged },
        maxRequests: args.staging.maxRequests,
        counter,
      })
    } finally {
      // Frees the pass prover's WASM instance and its SRS; a later pass makes a new one.
      await destroyStagingPassProver()
    }
  }
  const { attestation, counter: passCounter }: { attestation: InputAttestation; counter: number } = await stageWithRetries({
    takeCounter: args.staging.nextCounter,
    prove,
    stage: (stagingPass) => {
      args.onProgress({ step: 'staging', detail: `Staging the encrypted ${noun} with the CRISP server` })
      return stageInput(CRISP_SERVER_URL, { ...staged, stagingPass })
    },
    refresh: async () => {
      args.onProgress({ step: 'pass', detail: 'A voter registered meanwhile: proving the staging pass again against the newest census' })
      const newest = await args.refreshCensus()
      // The pass must never name a census older than the one this ballot (or its mask target) was prepared against.
      if (newest.leaves.length < passCensus.leaves.length) throw new Error('The census read from Aztec is older than the one already used; try again.')
      passCensus = newest
    },
    onWait: (reason) =>
      args.onProgress({
        step: 'staging',
        detail: reason === 'registrations' ? 'Waiting for the server to see the latest registrations…' : 'The server is busy; sending the staging pass again shortly…',
      }),
  })

  const id = inputId({
    program,
    e3Id,
    encryptedVoteHash,
    commitment: prepared.ctCommitment,
    slot,
    parentIndexPlusOne: result.parentIndexPlusOne,
  })
  if (attestation.inputId !== id || attestation.encryptedVoteHash !== encryptedVoteHash) {
    throw new Error('The server attested a different input than the one built')
  }
  const attested = availabilityDigest({ l1ChainId, program, e3Id, inputId: id, expiresAt: attestation.expiresAt })
  if (!(await isSignedBy(attested, attestation.signature, args.availabilitySigner))) {
    throw new Error('The attestation is not signed by the availability signer')
  }

  return {
    e3Id,
    encryptionVk: toBigints(result.encryption.vkFields),
    encryptionProof: toBigints(result.encryption.proofFields),
    encryptionPublicInputs: toBigints(result.encryption.publicInputs),
    crispVk: toBigints(result.crisp.vkFields),
    crispProof: toBigints(result.crisp.proofFields),
    slot,
    ctCommitment: prepared.ctCommitment,
    encryptedVoteHash,
    parentIndexPlusOne: result.parentIndexPlusOne,
    prevCommitment: pi[PI.PREV_COMMITMENT],
    censusRoot: args.census.root,
    expiresAt: attestation.expiresAt,
    signature: attestation.signature,
    encryptedVote: result.encryptedVote,
    attestation,
    stagingCounter: passCounter,
  }
}

/**
 * A vote is a signed one-hot ballot for the voter's own slot. A mask is an unsigned all-zero ballot for any registered slot: the
 * circuit adds it to the slot's current ciphertext, so the slot's choice is unchanged, and on Aztec it is indistinguishable from a
 * vote or a re-vote.
 */
export type BallotKind = { kind: 'vote'; option: number } | { kind: 'mask' }

type SubmitBallotArgs = {
  e3Id: bigint
  /** The slot written: the voter's own for a vote, the masked registrant's for a mask. */
  slot: Address
  numOptions: number
  ballot: BallotKind
  /** How many voters the poll page showed when the slot was picked: the census the passes prove against is never smaller. */
  knownMembers?: number
  onProgress: (progress: VoteProgress) => void
}

/** Whether the input is the end of its slot's chain once Aztec shows it (`unseen`: not in the logs yet, so confirmed once proven). */
export type HeadStatus = 'head' | 'superseded' | 'unseen'

const CONFIRM_ATTEMPTS = 3
const CONFIRM_PAUSE_MS = 4_000
const CENSUS_ATTEMPTS = 3
const CENSUS_PAUSE_MS = 3_000
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The poll's census from Aztec's logs, with at least `atLeast` leaves: a mask target is picked from a list of voters that may be newer
 * than a cached read, and a pass proved against an older census would name a root the server may have superseded (and tells it the
 * census it saw is small).
 */
async function fetchCensus(client: CrispAztec, e3Id: bigint, atLeast: number): Promise<Census> {
  for (let attempt = 1; ; attempt++) {
    invalidateLogs()
    const census = await client.getCensus(e3Id)
    if (census.leaves.length >= atLeast) return census
    if (attempt >= CENSUS_ATTEMPTS) throw new Error('The census Aztec shows is older than the voters this page lists. Try again in a moment.')
    await wait(CENSUS_PAUSE_MS)
  }
}

/** Reads the slot's chain from Aztec's logs until the input with this ciphertext shows, and says whether it is the slot's head. */
async function confirmHead(client: CrispAztec, e3Id: bigint, slot: Address, encryptedVoteHash: Hex): Promise<HeadStatus> {
  for (let attempt = 1; attempt <= CONFIRM_ATTEMPTS; attempt++) {
    try {
      invalidateLogs()
      const { logs, index } = await slotLogs(client, e3Id, slot)
      const entry = logs.find((log) => log.encryptedVoteHash.toLowerCase() === encryptedVoteHash.toLowerCase())
      if (entry) return entry.index === index ? 'head' : 'superseded'
    } catch (error) {
      console.warn('Could not confirm the slot head', error)
    }
    if (attempt < CONFIRM_ATTEMPTS) await wait(CONFIRM_PAUSE_MS)
  }
  return 'unseen'
}

export type SubmittedBallot = { txHash: string; head: HeadStatus }

/**
 * Encrypts a ballot to the poll's committee key, proves it in the browser, has the CRISP server stage the ciphertext and attest its
 * availability, and sends `cast` to the Aztec contract from this browser's account (fees paid by the SponsoredFPC).
 *
 * Votes and masks take the same requests in the same order, so the server cannot tell them apart by the traffic.
 *
 * Another input can land on the slot between reading its head and `cast`; the contract then reverts (`parent is not the slot head`)
 * instead of committing a ballot the tally would drop. The head is read again, the ballot proved again and sent again, a few times.
 *
 * @returns The Aztec transaction hash, and whether Aztec shows the input as the slot's head (the tally still has to be proven).
 */
export async function submitBallot({ e3Id, slot, numOptions, ballot, knownMembers = 0, onProgress }: SubmitBallotArgs): Promise<SubmittedBallot> {
  const noun = ballot.kind === 'vote' ? 'ballot' : 'mask'
  onProgress({ step: 'connecting', detail: 'Connecting to Aztec' })
  // Votes and masks alike are staged with this browser's own slot key, so only registered voters can add either.
  const ownKey = slotKeys.get(e3Id)
  if (!ownKey) throw new Error(`This browser does not hold the key of a slot registered for this poll, so it cannot ${noun === 'ballot' ? 'sign a ballot' : 'add a mask'}.`)
  if (ballot.kind === 'vote' && slotKeys.address(ownKey).toLowerCase() !== slot.toLowerCase()) {
    throw new Error('The slot does not belong to the key this browser holds.')
  }

  const [client, deployment, server, e3] = await Promise.all([
    getClient(),
    loadDeployment(),
    loadServerConfig(),
    publicClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3', args: [e3Id] }),
  ])
  const round = await client.getRound(e3Id)
  if (!round) throw new Error('The round is not open on Aztec yet.')
  const committeeKeyCommitment = await client.getCommitteeKey(e3Id)
  if (!committeeKeyCommitment) throw new Error('The committee key has not reached Aztec yet.')
  if (BigInt(committeeKeyCommitment) !== BigInt(e3.committeePublicKey)) {
    throw new Error("The committee key on Aztec is not the one Interfold published for this poll.")
  }
  if (!(await client.isSlotRegistered(e3Id, slot))) throw new Error('That slot is not registered for this poll.')
  if (!(await client.isSlotRegistered(e3Id, slotKeys.address(ownKey)))) throw new Error('This browser\'s slot is not registered for this poll yet.')
  // Counters are taken one per pass, as each is built (`staging.nextCounter`), so a voter out of passes learns it here, not mid-proof.
  if (stagingCounter.used(e3Id) >= server.staging_max_requests) throw outOfPasses(server.staging_max_requests)

  onProgress({ step: 'encrypting', detail: 'Fetching the committee key, the census and the circuits' })
  // Normally done by now: the poll page starts it when it opens. This waits for whatever is left, and never runs it twice.
  await warmUp(e3.paramSet)
  const [initialCensus, committeePublicKey] = await Promise.all([
    fetchCensus(client, e3Id, knownMembers),
    committeeKey(e3Id, e3.committeePublicKey),
    ensureCircuits(e3.paramSet),
  ]).then(([c, k]) => [c, k] as const)

  let headIndex: number | undefined
  const sent = await retryLostRace(
    async (attempt) => {
      if (attempt > 1) onProgress({ step: 'encrypting', detail: `Another input landed on the slot first: reading its head again (attempt ${attempt})` })
      invalidateLogs()
      const head = await resolveHead(client, e3Id, slot)
      headIndex = head?.index
      const census = attempt === 1 ? initialCensus : await fetchCensus(client, e3Id, initialCensus.leaves.length)
      const args = await buildCast({
        client,
        paramSet: e3.paramSet,
        e3Id,
        slot,
        credits: round.credits,
        numOptions,
        census,
        committeePublicKey,
        availabilitySigner: server.signer,
        program: deployment.program,
        head,
        staging: { signer: ownKey, maxRequests: server.staging_max_requests, nextCounter: () => stagingCounter.next(e3Id, server.staging_max_requests) },
        refreshCensus: () => fetchCensus(client, e3Id, census.leaves.length),
        vote: ballot.kind === 'vote' ? { option: ballot.option, signer: ownKey } : undefined,
        onProgress,
      })
      onProgress({ step: 'sending', detail: `Proving and sending the ${noun} to Aztec: about a minute, keep this tab open` })
      // Kept before the send: a transaction reported dropped may still land, and a re-vote needs these bytes whenever it does.
      ciphertexts.set(e3Id, args.encryptedVote)
      try {
        const result = await client.cast(args)
        return { txHash: result.txHash, args }
      } catch (error) {
        // A transaction reported dropped or reverted may have landed after all: if this very ciphertext is in the slot's chain, it is sent.
        invalidateLogs()
        const landed = findLanded((await slotLogs(client, e3Id, slot).catch(() => undefined))?.logs ?? [], args.encryptedVoteHash)
        if (landed) return { txHash: landed.origin.txHash, args }
        throw error
      }
    },
    async () => {
      invalidateLogs()
      return (await slotLogs(client, e3Id, slot)).index !== headIndex
    },
    undefined,
    (attempt) => console.warn(`The ${noun} lost the race for its slot (attempt ${attempt}); retrying`),
  )
  // From here the slot's head is this ciphertext, unless something landed after it.
  invalidateLogs()
  onProgress({ step: 'sending', detail: 'Included on Aztec: checking it against the slot head' })
  const head = await confirmHead(client, e3Id, slot, sent.args.encryptedVoteHash)
  onProgress({ step: 'done', detail: 'Included on Aztec' })
  return { txHash: sent.txHash, head }
}

/** A uniform index in `[0, total)`: rejection sampling, so no registrant gets more cover than another. */
function uniformIndex(total: bigint): bigint {
  const range = 1n << 256n
  const limit = range - (range % total)
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    const draw = bytes.reduce((acc, b) => (acc << 8n) | BigInt(b), 0n)
    if (draw < limit) return draw % total
  }
}

/** A uniformly random registered slot of the poll, as a mask target. */
export function randomRegistrant(members: readonly Address[]): Address {
  if (members.length === 0) throw new Error('Nobody has verified for this poll yet, so there is no slot to mask.')
  return members[Number(uniformIndex(BigInt(members.length)))]
}

// ---------------------------------------------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------------------------------------------

/** Registers this browser's slot for the poll with a ZKPassport `compressed` proof bound to this browser's Aztec account. */
export async function registerSlot(args: { e3Id: bigint; proof: CompressedProofResult & { version?: string } }): Promise<{ slot: Address; txHash: string }> {
  const client = await getClient()
  const slot = slotKeys.address(slotKeys.getOrCreate(args.e3Id))
  const sent = await client.register({ e3Id: args.e3Id, slot, proof: args.proof })
  invalidateLogs()
  return { slot, txHash: sent.txHash }
}

// ---------------------------------------------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------------------------------------------

export type InputKind = BallotKind['kind']
export type InputReceipt = { at: number; txHash: string; slot: Address; head?: HeadStatus }

const receiptKey = (kind: InputKind, e3Id: bigint) => `crisp-signal:${kind}:${CHAIN.id}:${e3Id}`

/**
 * This browser's memory of the last vote and last mask it sent for a poll. Never the option chosen: only that an input was sent, so
 * the page can say "you voted" without the server or chain knowing.
 */
export const inputReceipt = {
  get: (kind: InputKind, e3Id: bigint): InputReceipt | null => {
    try {
      return JSON.parse(localStorage.getItem(receiptKey(kind, e3Id)) ?? 'null')
    } catch {
      return null
    }
  },
  set: (kind: InputKind, e3Id: bigint, receipt: Omit<InputReceipt, 'at'>) =>
    localStorage.setItem(receiptKey(kind, e3Id), JSON.stringify({ at: Date.now(), ...receipt })),
}
