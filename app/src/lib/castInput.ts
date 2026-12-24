import type { AztecSession, BuildCastInputs, CastArguments, Census, CiphertextStore, CrispAztecGated, CrispAztecList, SentTx, TypedDataSigner } from '@crisp-e3/aztec'
import type { Address, Hex } from 'viem'
import { CHAIN, INTERFOLD_ADDRESS, type PilotConfig } from '../config'
import { loadCrispSdk, loadSdk, transactionSession } from './aztec'
import { ciphertexts } from './ciphertexts'
import { ensureCircuits, releaseBallotProver } from './circuits'
import { loadPilotServer, pilotClient, type PilotPoll } from './pilot'
import { findLanded, retryLostRace } from './stagingRetry'
import type { HeadStatus } from './vote'

/*
 * Casting in the testnet pilots, with the round client of `@crisp-e3/aztec`. The two kinds of poll differ in what a voter's slot is (a
 * listed wallet, or a voting key made for the poll) and so in who signs: a `Voter` says how.
 */

export type CastStep = 'connecting' | 'encrypting' | 'signing' | 'proving' | 'staging' | 'sending' | 'confirming'

export type Voter = {
  config: PilotConfig
  /** The `kind` of the CRISP server that serves these polls. */
  serverKind: string
  /** The Aztec contract, for reads. */
  client: () => Promise<CrispAztecList | CrispAztecGated>
  /** Casts from the account of `session`. */
  cast: (session: AztecSession, args: CastArguments) => Promise<SentTx>
  /** Who can vote now, checked against the contract. */
  census: () => Promise<Census>
  /** The voter's own slot. */
  own: Address
  /** How many votes a slot has. */
  votes: (slot: Address) => number
  /** Signs the ballot with the key of the voter's own slot. */
  signBallot: TypedDataSigner
  /** Signs the request to store a ciphertext, with the same key. */
  stagingSigner: Extract<BuildCastInputs['staging'], { signer: unknown }>['signer']
  /** Where the next staging-pass counter is kept. The server takes each once; a spent one only costs another proof. */
  counterKey: string
}

/** The bytes this browser staged for one slot, for `resolveSlotHead`. */
const cacheOf = (slot: Address): CiphertextStore => ({
  get: (e3Id, hash) => ciphertexts.get(e3Id, slot, hash),
  set: (e3Id, bytes) => ciphertexts.set(e3Id, slot, bytes),
})

/** The input this browser sent last for a poll with a slot. Never the option chosen. */
export type CastReceipt = { at: number; txHash: string; slot: Address; head: HeadStatus }

export type CastKind = 'vote' | 'mask'
const receiptKey = (kind: CastKind, e3Id: bigint, own: Address) => `crisp-signal:members-${kind}:${e3Id}:${own.toLowerCase()}`

/** `own`: the voter's own slot, also for a mask of another one. */
export const castReceipt = {
  get(kind: CastKind, e3Id: bigint, own: Address): CastReceipt | undefined {
    const stored = localStorage.getItem(receiptKey(kind, e3Id, own))
    return stored ? (JSON.parse(stored) as CastReceipt) : undefined
  },
  set(kind: CastKind, e3Id: bigint, own: Address, receipt: CastReceipt) {
    localStorage.setItem(receiptKey(kind, e3Id, own), JSON.stringify(receipt))
  },
}

const CONFIRM_ATTEMPTS = 3
const CONFIRM_PAUSE_MS = 4_000

/** How the tally treats an input that was sent, as far as Aztec's logs show it yet. */
async function headStatus(inputs: Parameters<typeof import('@crisp-e3/aztec').confirmSelection>[0], sent: { encryptedVoteHash: Hex; parentIndexPlusOne: number }): Promise<HeadStatus> {
  const { confirmSelection } = await loadSdk()
  for (let attempt = 1; attempt <= CONFIRM_ATTEMPTS; attempt++) {
    try {
      const { committed, selected, superseded } = await confirmSelection(inputs, sent)
      if (committed) return selected ? 'head' : superseded ? 'superseded' : 'dropped'
    } catch (error) {
      console.warn('Could not confirm the input against the slot head', error)
    }
    if (attempt < CONFIRM_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, CONFIRM_PAUSE_MS))
  }
  return 'unseen'
}

/**
 * Casts one input for `slot` on Aztec: a vote signed with the key of the voter's own slot, or a mask, an empty ballot any voter of the
 * poll can add to any slot. Nothing the server says is taken on trust: the committee key is checked against Ethereum's commitment
 * before the ciphertext is sent to it, and the census is the contract's own.
 */
export async function castInput({
  poll,
  voter,
  slot,
  option,
  onStep,
}: {
  poll: Pick<PilotPoll, 'e3Id' | 'program' | 'paramSet' | 'numOptions'>
  voter: Voter
  slot: Address
  /** The chosen option, or undefined for a mask. */
  option: number | undefined
  onStep: (step: CastStep) => void
}): Promise<CastReceipt> {
  const { e3Id, program } = poll
  const { crispServerUrl } = voter.config
  onStep('connecting')
  const [sdk, crisp, client, server] = await Promise.all([loadSdk(), loadCrispSdk(), voter.client(), loadPilotServer(voter.config, voter.serverKind)])
  const [census, aztecKey, committeeKeyCommitment, committeePublicKey] = await Promise.all([
    voter.census(),
    client.getCommitteeKey(e3Id),
    sdk.getL1CommitteeKeyCommitment(pilotClient, INTERFOLD_ADDRESS, e3Id),
    crisp.getRoundPublicKey(crispServerUrl, e3Id),
    ensureCircuits(poll.paramSet),
  ])
  if (!aztecKey || BigInt(aztecKey) !== BigInt(committeeKeyCommitment)) throw new Error('The committee key on Aztec is not the one Interfold published for this poll.')

  const { stagingSigner } = voter
  const votes = voter.votes(slot)
  const inputs = { client, e3Id, slot, cache: cacheOf(slot), serverUrl: crispServerUrl }
  let lastSeen = 0
  const { txHash, args } = await retryLostRace(
    async () => {
      onStep('encrypting')
      const slotState = await sdk.resolveSlotHead(inputs)
      lastSeen = slotState.lastSeenPlusOne
      const args = await sdk
        .buildCast({
          serverUrl: crispServerUrl,
          program,
          l1ChainId: CHAIN.id,
          e3Id,
          slot,
          credits: BigInt(votes),
          numOptions: poll.numOptions,
          census,
          committeePublicKey,
          committeeKeyCommitment,
          availabilitySigner: server.signer,
          slotState,
          ballot:
            option === undefined
              ? undefined
              : {
                  vote: Array.from({ length: poll.numOptions }, (_, i) => (i === option ? votes : 0)),
                  sign: (typedData) => (onStep('signing'), voter.signBallot(typedData)),
                },
          staging: {
            signer:
              typeof stagingSigner === 'function'
                ? (digest) => (onStep('staging'), stagingSigner(digest))
                : { signTypedData: (typedData) => (onStep('staging'), stagingSigner.signTypedData(typedData)) },
            // The voter's own votes, also when the input is a mask of a slot with others.
            credits: BigInt(voter.votes(voter.own)),
            maxRequests: server.staging_max_requests,
            counter: Number(localStorage.getItem(voter.counterKey) ?? 0),
          },
          refreshStagingCensus: voter.census,
          onProgress: () => onStep('proving'),
        })
        // Before the transaction proof makes its own WASM instance.
        .finally(() => Promise.all([releaseBallotProver(poll.paramSet), sdk.destroyStagingPassProver()]))
      localStorage.setItem(voter.counterKey, String(args.stagingCounter + 1))
      onStep('sending')
      // Kept before the send: a transaction reported dropped may still land, and the next input needs these bytes if it does.
      await inputs.cache.set(e3Id, args.encryptedVote)
      // Each input is sent from an account of its own, so the sender ties no two of them together.
      try {
        return { txHash: (await voter.cast(await transactionSession(), args)).txHash, args }
      } catch (error) {
        const landed = findLanded(await client.logs('InputCommitted', { e3Id }).catch(() => []), args.encryptedVoteHash)
        if (landed) return { txHash: landed.origin.txHash, args }
        throw error
      }
    },
    async () => (await sdk.slotLastSeen(inputs)) !== lastSeen,
    undefined,
    (attempt) => console.warn(`The input lost the race for its slot (attempt ${attempt}); retrying`),
  )
  onStep('confirming')
  return { at: Date.now(), txHash, slot, head: await headStatus(inputs, args) }
}
