import type { CircuitPreset, ProofStage, SlotHead } from '@crisp-e3/sdk'
import type { CastArguments, Census, InputAttestation } from '@crisp-e3/aztec'
import type { CompressedProofResult, CrispAztec } from '@crisp-e3/aztec/passport'
import { bytesToHex, getAddress, hexToBytes, keccak256, recoverAddress, type Address, type Hex } from 'viem'
import { sign } from 'viem/accounts'
import { CHAIN, CRISP_SERVER_URL, INTERFOLD_ADDRESS, RPC_URL } from '../config'
import { interfoldAbi } from './abi'
import { createTransactionAccount, getClient, invalidateLogs, loadCrispSdk, loadDeployment, loadSdk, loadServerConfig, slotKeys, type TransactionAccount } from './aztec'
import { stagingCounterKey } from './backup'
import { ciphertexts } from './ciphertexts'
import { fetchStagedCiphertext } from './stagedCiphertext'
import { ensureCircuits, releaseBallotProver } from './circuits'
import { isTicketSpent } from './heldTicket'
import { assertDeployedForPreset, readDeployedVkHashes, type DeployedVkHashes } from './vkHashes'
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
// The slot's head. A new input extends the head of its slot, so its bytes are needed: they are fetched from the server by their hash
// (every time, see `resolveSlotState`), with the server's proven head and this browser's own copy (`ciphertexts.ts`) as the fallbacks.
// ---------------------------------------------------------------------------------------------------------------

/** The `InputCommitted` logs of `slot`, from Aztec's public logs (which show an input the moment its block exists). */
async function slotInputs(client: CrispAztec, e3Id: bigint, slot: Address) {
  return (await client.logs('InputCommitted', { e3Id })).filter((log) => log.slot.toLowerCase() === slot.toLowerCase())
}

type SlotInput = Awaited<ReturnType<typeof slotInputs>>[number]

/** Index + 1 of the slot's latest committed input, usable or not: the guard `CrispAztec.cast` checks (0 for a slot with none). */
const lastSeenOf = (logs: readonly Pick<SlotInput, 'index'>[]): number => logs.reduce((latest, log) => Math.max(latest, log.index + 1), 0)

/**
 * Where a slot stands for the next input: `head` is the entry the tally counts as the slot's head, which the input names as its parent
 * (none when the slot holds nothing usable); `lastSeenPlusOne` is the slot's latest committed input, usable or not, which `cast` carries
 * as its guard (a lost race reverts); `preset` is the circuit preset the entries were judged under.
 */
export type SlotState = { head: SlotHead | undefined; lastSeenPlusOne: number; preset: CircuitPreset }

/**
 * The bytes of one entry of the slot: the requests are the same for every input, whoever staged it, whatever this browser holds and
 * whatever the server answers (a request made only when the head is someone else's, or only when the server fails to serve it, would
 * tell a mask from a re-vote to a server that picks which requests fail). So: the entry by hash; if that is not a 200 with the right
 * bytes, always the proven head from `state/previous-ciphertext` as well; only then this browser's own copy. Each is checked against
 * the hash Aztec logged.
 */
async function bytesOfEntry(e3Id: bigint, slot: Address, entry: Pick<SlotInput, 'encryptedVoteHash'>): Promise<Uint8Array | undefined> {
  const { CrispSDK } = await loadCrispSdk()
  const hash = entry.encryptedVoteHash
  const staged = await fetchStagedCiphertext(e3Id, hash)
  if (staged) return staged
  const proven = await new CrispSDK(CRISP_SERVER_URL).getPreviousCiphertext(e3Id, slot).catch(() => undefined)
  if (proven && keccak256(proven.ciphertext) === hash) return proven.ciphertext
  return ciphertexts.get(e3Id, slot, hash)
}

/**
 * The slot's head and guard, read from Aztec's public logs with the bytes of each entry the head rule has to judge: an entry counts
 * only if its bytes re-commit to the logged commitment (`reproducesCommitment`), exactly as the tally decides, and its parent is the
 * end of the usable chain. When the bytes of an entry that could decide the head are in no source this browser can read, the head is
 * open and is never guessed (an input naming the wrong parent is committed and then dropped): `SlotHeadUnavailable`, so the voter retries
 * later. Needs the round's circuit preset registered (the commitments depend on the BFV parameters).
 */
export async function resolveSlotState(client: CrispAztec, e3Id: bigint, slot: Address): Promise<SlotState> {
  const [{ slotHeadIndex, reproducesCommitment, registeredPreset }, { SlotHeadUnavailable }] = await Promise.all([loadCrispSdk(), loadSdk()])
  const preset = registeredPreset()
  if (!preset) throw new Error("No circuit preset is registered for this poll's parameter set yet, so the slot's head cannot be judged.")
  const logs = await slotInputs(client, e3Id, slot)
  const lastSeenPlusOne = lastSeenOf(logs)
  const usable = new Map<number, Uint8Array>()
  try {
    const index = await slotHeadIndex(logs, slot, async (entry) => {
      const bytes = await bytesOfEntry(e3Id, slot, entry)
      if (!bytes) {
        const parent = entry.parentIndexPlusOne === 0 ? undefined : usable.get(entry.parentIndexPlusOne - 1)
        throw new SlotHeadUnavailable(
          { index: entry.index, commitment: entry.ctCommitment, encryptedVoteHash: entry.encryptedVoteHash },
          parent && { ciphertext: parent, index: entry.parentIndexPlusOne - 1 },
          lastSeenPlusOne,
        )
      }
      const ok = reproducesCommitment(bytes, entry.ctCommitment)
      if (ok) usable.set(entry.index, bytes)
      return ok
    })
    return { head: index === undefined ? undefined : { ciphertext: usable.get(index)!, index }, lastSeenPlusOne, preset }
  } catch (error) {
    if (error instanceof SlotHeadUnavailable) {
      throw new Error(
        `This slot's input ${error.candidate.index} is on Aztec, but its bytes are in no source this browser can read yet (the CRISP server's staged copy, ` +
          "its proven view, or this browser's own), so which entry is the slot's head is open. Try again in a moment; the server reads Aztec " +
          'once an epoch is proven, about one to two hours after the input, if it cannot serve the staged copy.',
        { cause: error },
      )
    }
    throw error
  }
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
  /** What the contract was deployed with (`readDeployedVkHashes`), read before proving so that no proof is lost to a failed read. */
  deployedVkHashes: DeployedVkHashes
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
  /** Where the slot stands (`resolveSlotState`): the parent this input names and the guard `cast` carries. */
  slotState: SlotState
  /**
   * The round's committee key commitment as Interfold records it on L1, read through the app's own L1 endpoint
   * (`getL1CommitteeKeyCommitment`): the ballot is checked to be encrypted under it BEFORE anything is sent to the server.
   */
  committeeKeyCommitment: Hex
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
 * `buildCast` of `@crisp-e3/aztec`, except that the slot head is the caller's (resolved from Aztec's logs, see
 * {@link resolveSlotState}) instead of whatever the server has indexed so far.
 */
async function buildCast(args: BuildCastArgs): Promise<{ cast: CastArguments; stagingTag: Hex }> {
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
  const { head } = args.slotState
  if (args.slotState.preset !== crisp.registeredPreset()) {
    throw new Error(`The slot state was judged under the ${args.slotState.preset} preset, but ${crisp.registeredPreset() ?? 'no preset'} is registered: try again.`)
  }
  const prepared = await prepareBallot(head ? { ...inputs, previousCiphertext: head.ciphertext, previousIndex: head.index } : inputs)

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
  assertDeployedForPreset(args.deployedVkHashes, result)

  const pi = result.crisp.publicInputs.map((value) => BigInt(value))
  if (pi.length !== 10) throw new Error(`The ballot proof has ${pi.length} public inputs, expected 10`)
  if (result.encryption.publicInputs.length !== 3) {
    throw new Error('The encryption proof has an unexpected number of public inputs')
  }
  // Before anything leaves the device: the key the ballot was encrypted under is the one L1 records for the round, whatever the server served.
  if (BigInt(result.encryption.publicInputs[0]) !== BigInt(args.committeeKeyCommitment)) {
    throw new Error("The ballot is encrypted to a committee key other than the round's on Ethereum: the key served is not the round's. Nothing was sent to the server.")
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
  /** The tag of the pass the server accepted: the credential of this ballot's fee ticket. */
  let stagingTag: Hex | undefined
  const { attestation, counter: passCounter }: { attestation: InputAttestation; counter: number } = await stageWithRetries({
    takeCounter: args.staging.nextCounter,
    prove,
    stage: async (stagingPass) => {
      args.onProgress({ step: 'staging', detail: `Staging the encrypted ${noun} with the CRISP server` })
      const attested = await stageInput(CRISP_SERVER_URL, { ...staged, stagingPass })
      // `census_root, round_id, request_digest_hi, request_digest_lo, max_requests, tag`; set only for a pass the server accepted.
      stagingTag = stagingPass.publicInputs[5]
      return attested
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

  if (!stagingTag) throw new Error('The staging pass carries no tag')
  const cast: CastArguments = {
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
    lastSeenPlusOne: args.slotState.lastSeenPlusOne,
    prevCommitment: pi[PI.PREV_COMMITMENT],
    censusRoot: args.census.root,
    expiresAt: attestation.expiresAt,
    signature: attestation.signature,
    encryptedVote: result.encryptedVote,
    attestation,
    stagingCounter: passCounter,
  }
  return { cast, stagingTag }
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

/**
 * What became of an input once Aztec shows it (the SDK's `Selection`): `head`, the tally's head of the slot is this input;
 * `superseded`, a later input (a re-vote, or a mask, which adds zero) extends it through the chain of usable entries, so it still
 * counts; `dropped`, it is committed but its parent was not the end of the usable chain, so the tally ignores it; `unseen`, not in the
 * logs yet, so it is confirmed once proven.
 */
export type HeadStatus = 'head' | 'superseded' | 'dropped' | 'unseen'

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

/**
 * `confirmSelection` of `@crisp-e3/aztec`, on this app's own head resolution (so the requests stay the same for every input): how the
 * tally treats the input `sent` once it is in the logs. Pure given the logs and the head's index.
 */
export function selectionOf(
  logs: readonly Pick<SlotInput, 'index' | 'parentIndexPlusOne' | 'encryptedVoteHash'>[],
  headIndex: number | undefined,
  sent: { encryptedVoteHash: Hex; parentIndexPlusOne: number },
): HeadStatus {
  const own = logs.find((log) => log.encryptedVoteHash.toLowerCase() === sent.encryptedVoteHash.toLowerCase() && log.parentIndexPlusOne === sent.parentIndexPlusOne)
  if (!own) return 'unseen'
  if (headIndex === own.index) return 'head'
  // The head's chain of parents: an input on it, below the head, still counts through what was built on it.
  const parents = new Map(logs.map((log) => [log.index, log.parentIndexPlusOne - 1]))
  let walk = headIndex
  while (walk !== undefined && walk >= 0 && walk !== own.index) walk = parents.get(walk)
  return walk === own.index ? 'superseded' : 'dropped'
}

/** Reads the slot's chain from Aztec's logs until the input shows, and says how the tally treats it (`selectionOf`). */
async function confirmSelection(client: CrispAztec, e3Id: bigint, slot: Address, sent: { encryptedVoteHash: Hex; parentIndexPlusOne: number }): Promise<HeadStatus> {
  for (let attempt = 1; attempt <= CONFIRM_ATTEMPTS; attempt++) {
    try {
      invalidateLogs()
      const logs = await slotInputs(client, e3Id, slot)
      if (selectionOf(logs, undefined, sent) !== 'unseen') {
        const { head } = await resolveSlotState(client, e3Id, slot)
        return selectionOf(logs, head?.index, sent)
      }
    } catch (error) {
      // Includes a head that is still open (`SlotHeadUnavailable`): the input is then confirmed once proven.
      console.warn('Could not confirm the input against the slot head', error)
    }
    if (attempt < CONFIRM_ATTEMPTS) await wait(CONFIRM_PAUSE_MS)
  }
  return 'unseen'
}

/**
 * The kept ciphertexts a finished `submitBallot` may drop, and only those: the attempts that lost the race for the slot, the sent input
 * itself when a later input extends it or the tally dropped it, and the parent it extended once it is the head. Never a blanket "all others of the slot": a
 * newer head, or a cast another tab has not finished, is not this call's to delete.
 */
export function staleCiphertexts(done: { attempted: ReadonlySet<Hex>; sent: Hex; parent: Hex | undefined; head: HeadStatus }): Hex[] {
  const stale = [...done.attempted].filter((hash) => hash !== done.sent)
  if (done.head === 'superseded' || done.head === 'dropped') stale.push(done.sent)
  else if (done.head === 'head' && done.parent) stale.push(done.parent)
  return stale
}

export type SubmittedBallot = { txHash: string; head: HeadStatus }

/**
 * Encrypts a ballot to the poll's committee key, proves it in the browser, has the CRISP server stage the ciphertext and attest its
 * availability, and sends `cast` to the Aztec contract from this browser's account (fees paid by the SponsoredFPC).
 *
 * Votes and masks take the same requests in the same order (see `resolveSlotState`: the head's hash, then the proven head whenever the hash
 * route does not answer, whatever this browser holds), so the server cannot tell them apart by the traffic.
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

  const clientReady = getClient()
  const [client, deployment, server, e3, deployedVkHashes] = await Promise.all([
    clientReady,
    loadDeployment(),
    loadServerConfig(),
    publicClient.readContract({ address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'getE3', args: [e3Id] }),
    clientReady.then(readDeployedVkHashes),
  ])
  if (getAddress(e3.e3Program) !== deployment.program) throw new Error("This poll's round is run by another CRISP program than the board's. Do not vote in it.")
  const round = await client.getRound(e3Id)
  if (!round) throw new Error('The round is not open on Aztec yet.')
  // The commitment the ballot is checked to be encrypted under: from Ethereum through the app's own endpoint, never one the server named;
  // the Aztec contract must hold the same one.
  const { getL1CommitteeKeyCommitment } = await loadSdk()
  const committeeKeyCommitment = await getL1CommitteeKeyCommitment(publicClient, INTERFOLD_ADDRESS, e3Id)
  const aztecCommitment = await client.getCommitteeKey(e3Id)
  if (!aztecCommitment) throw new Error('The committee key has not reached Aztec yet.')
  if (BigInt(aztecCommitment) !== BigInt(committeeKeyCommitment)) {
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
    committeeKey(e3Id, committeeKeyCommitment),
    ensureCircuits(e3.paramSet),
  ]).then(([c, k]) => [c, k] as const)

  let lastSeen = 0
  /** The ciphertext the latest attempt extended, and every ciphertext this call kept for an attempt: what the cleanup below may drop. */
  let parent: Hex | undefined
  const attempted = new Set<Hex>()
  const sent = await retryLostRace(
    async (attempt) => {
      if (attempt > 1) onProgress({ step: 'encrypting', detail: `Another input landed on the slot first: reading its head again (attempt ${attempt})` })
      invalidateLogs()
      const slotState = await resolveSlotState(client, e3Id, slot)
      lastSeen = slotState.lastSeenPlusOne
      parent = slotState.head ? keccak256(slotState.head.ciphertext) : undefined
      const census = attempt === 1 ? initialCensus : await fetchCensus(client, e3Id, initialCensus.leaves.length)
      const { cast: args, stagingTag } = await buildCast({
        deployedVkHashes,
        paramSet: e3.paramSet,
        e3Id,
        slot,
        credits: round.credits,
        numOptions,
        census,
        committeePublicKey,
        availabilitySigner: server.signer,
        program: deployment.program,
        slotState,
        committeeKeyCommitment,
        staging: { signer: ownKey, maxRequests: server.staging_max_requests, nextCounter: () => stagingCounter.next(e3Id, server.staging_max_requests) },
        refreshCensus: () => fetchCensus(client, e3Id, census.leaves.length),
        vote: ballot.kind === 'vote' ? { option: ballot.option, signer: ownKey } : undefined,
        onProgress,
      })
      onProgress({ step: 'sending', detail: `Proving and sending the ${noun} to Aztec: about a minute, keep this tab open` })
      // The ballot is sent from an account of its own and paid with a ticket the server issues for it, asked for before the cast is built:
      // the slot key authorizes the cast, so the account is only the sender, and the pass the server accepted is the credential. A refusal
      // (403, 429) ends here: nothing was sent.
      const { client: sender, pay } = (await createTransactionAccount()).transaction()
      await pay({ kind: 'cast', e3Id, tag: stagingTag })
      // Kept before the send: a transaction reported dropped may still land, and a re-vote needs these bytes whenever it does.
      attempted.add(args.encryptedVoteHash)
      await ciphertexts.set(e3Id, slot, args.encryptedVote)
      try {
        const result = await sender.cast(args)
        return { txHash: result.txHash, args }
      } catch (error) {
        // A transaction reported dropped or reverted may have landed after all: if this very ciphertext is in the slot's chain, it is sent.
        invalidateLogs()
        const landed = findLanded(await slotInputs(client, e3Id, slot).catch(() => []), args.encryptedVoteHash)
        if (landed) return { txHash: landed.origin.txHash, args }
        throw error
      }
    },
    async () => {
      invalidateLogs()
      return lastSeenOf(await slotInputs(client, e3Id, slot)) !== lastSeen
    },
    undefined,
    (attempt) => console.warn(`The ${noun} lost the race for its slot (attempt ${attempt}); retrying`),
  )
  // From here the slot's head is this ciphertext, unless something landed after it.
  invalidateLogs()
  onProgress({ step: 'sending', detail: 'Included on Aztec: checking it against the slot head' })
  const head = await confirmSelection(client, e3Id, slot, sent.args)
  // Cleanup is about this call's own inputs only, never "everything else of the slot": a newer head, or a cast another tab has not
  // finished, stays. What this call may drop: the attempts that lost the race for the slot, this input too if Aztec shows it superseded,
  // and the parent it extended once this input is the head (nothing can extend the parent any more).
  await Promise.all(staleCiphertexts({ attempted, sent: sent.args.encryptedVoteHash, parent, head }).map((hash) => ciphertexts.remove(e3Id, slot, hash)))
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

/**
 * Registers this browser's slot for the poll with a ZKPassport `compressed` proof bound to `account`, the fresh account made for this
 * registration (`createTransactionAccount`, before the proof was asked for) and used for nothing else. The proof is also the
 * credential of the fee ticket the CRISP server issues for the transaction.
 */
export async function registerSlot(args: {
  e3Id: bigint
  proof: CompressedProofResult & { version?: string }
  account: TransactionAccount
}): Promise<{ slot: Address; txHash: string }> {
  const slot = slotKeys.address(slotKeys.getOrCreate(args.e3Id))
  const { client: sender, pay } = args.account.transaction()
  let sent
  try {
    sent = await sender.register({ e3Id: args.e3Id, slot, proof: args.proof, onCapsule: (proof) => pay({ kind: 'register', e3Id: args.e3Id, proof }) })
  } catch (error) {
    // A retry reuses the account's ticket (the server would answer "still valid"), unless the chain says it was spent.
    if (isTicketSpent(error)) args.account.held.ticket = undefined
    throw error
  }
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
  /** Forgets both receipts of a poll: they describe inputs sent with a slot key this browser no longer holds. */
  clear: (e3Id: bigint) => {
    for (const kind of ['vote', 'mask'] as const) localStorage.removeItem(receiptKey(kind, e3Id))
  },
}
