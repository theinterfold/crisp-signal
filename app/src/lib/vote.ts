import type { ProofStage, SlotHead } from '@crisp-e3/sdk'
import type { CastArguments, Census, InputAttestation } from '@crisp-e3/aztec'
import type { CompressedProofResult, CrispAztec } from '@crisp-e3/aztec/passport'
import { bytesToHex, getAddress, hexToBytes, keccak256, recoverAddress, type Address, type Hex } from 'viem'
import { sign } from 'viem/accounts'
import { CHAIN, CRISP_SERVER_URL, INTERFOLD_ADDRESS, RPC_URL } from '../config'
import { interfoldAbi } from './abi'
import { createTransactionAccount, getClient, invalidateLogs, loadCrispSdk, loadDeployment, loadSdk, loadServerConfig, slotKeys, type TransactionAccount } from './aztec'
import { stagingCounterKey } from './backup'
import { ciphertexts } from './ciphertexts'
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
// (every time, see `resolveHead`), with this browser's own copy (`ciphertexts.ts`) as the fallback.
// ---------------------------------------------------------------------------------------------------------------

/** A secure-8192 ciphertext is 368,666 bytes (README); the server never sends more than a round's object limit. */
const MAX_CIPHERTEXT_BYTES = 1024 * 1024

/**
 * The bytes of an input the server staged and attested, by their keccak256, whether or not Aztec has proven their epoch yet: every
 * voter, not only the one who staged them, can then extend the slot at once.
 *
 * INTEGRATION POINT (CRISP server): this asks the existing hash-addressed route `GET /availability/objects/{hash}`. That route reads
 * the server's availability objects and external outputs, not the staged inputs, so until the server's change that serves staged bytes
 * by hash (CRISP, audit H-2) lands it answers 404 and the caller falls back. If the route is named differently there, change the URL
 * here and nothing else. The bytes are checked against the hash, so the server is not trusted for them.
 */
async function fetchStagedCiphertext(e3Id: bigint, hash: Hex): Promise<Uint8Array | undefined> {
  try {
    const res = await fetch(`${CRISP_SERVER_URL}/availability/objects/${hash}?e3_id=${e3Id}`, { headers: { Accept: 'application/octet-stream' } })
    if (!res.ok) return undefined
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.length > MAX_CIPHERTEXT_BYTES || keccak256(bytes) !== hash) {
      console.warn('The CRISP server returned bytes that are not the staged input', hash)
      return undefined
    }
    return bytes
  } catch (error) {
    console.warn('Could not fetch the staged input from the CRISP server', error)
    return undefined
  }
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
  const hash = logs.find((log) => log.index === index)!.encryptedVoteHash

  // One request for every input, whoever staged it and whatever this browser holds: a request made only when the head is someone
  // else's would tell the server a mask or a vote over a mask from a re-vote. This browser's copy is the fallback, not the shortcut.
  const staged = await fetchStagedCiphertext(e3Id, hash)
  if (staged) return { ciphertext: staged, index }
  const local = await ciphertexts.get(e3Id, hash)
  if (local) return { ciphertext: local, index }

  // Only reached when the server does not serve staged bytes by hash (yet) and this browser did not stage the head: the server's own
  // index of proven heads, which has the bytes once the epoch is proven.
  const head = await new CrispSDK(CRISP_SERVER_URL).getPreviousCiphertext(e3Id, slot)
  if (!head || head.index !== index || keccak256(head.ciphertext) !== hash) {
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
 * `buildCast` of `@crisp-e3/aztec`, except that the slot head is the caller's (resolved from Aztec's logs, see
 * {@link resolveHead}) instead of whatever the server has indexed so far.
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
  assertDeployedForPreset(args.deployedVkHashes, result)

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
 * Votes and masks take the same requests in the same order (the head is always asked for by its hash, see `resolveHead`), so the
 * server cannot tell them apart by the traffic. [INTERIM: until the server serves staged bytes by hash, a head this browser did not
 * stage falls back to `state/previous-ciphertext`, a request a re-vote on one's own slot does not make.]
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
        head,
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
      await ciphertexts.set(e3Id, args.encryptedVote)
      try {
        const result = await sender.cast(args)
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
  // Only the poll's newest input of this browser is kept; one that another input already extended is of no use to anybody.
  await ciphertexts.keepOnly(e3Id, head === 'superseded' ? undefined : sent.args.encryptedVoteHash)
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
}
