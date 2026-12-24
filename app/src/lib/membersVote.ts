import type { AztecSession, Census, CiphertextStore, CrispAztecList, TypedDataSigner } from '@crisp-e3/aztec'
import { getAddress, hashTypedData, recoverAddress, type Address, type Hex } from 'viem'
import { CHAIN, INTERFOLD_ADDRESS } from '../config'
import { getSession, loadCrispSdk, loadSdk, transactionSession } from './aztec'
import { ciphertexts } from './ciphertexts'
import { ensureCircuits, releaseBallotProver } from './circuits'
import { loadMembersDeployment, membersClient, membersConfig, type MembersPoll } from './members'
import { findLanded, retryLostRace } from './stagingRetry'
import type { HeadStatus } from './vote'

/*
 * Casting in a voter-list poll: the round client of `@crisp-e3/aztec` with the voter's wallet as the slot key. Unlike in a ZKPassport
 * poll, the slot is the wallet's own address and nobody registers, so the server can see whose staging pass a ciphertext came with.
 */

export type MemberStep = 'connecting' | 'encrypting' | 'signing' | 'proving' | 'staging' | 'sending' | 'confirming'

/** The bytes this browser staged for one slot, for `resolveSlotHead`. */
const cacheOf = (slot: Address): CiphertextStore => ({
  get: (e3Id, hash) => ciphertexts.get(e3Id, slot, hash),
  set: (e3Id, bytes) => ciphertexts.set(e3Id, slot, bytes),
})

/** The next staging-pass counter of a wallet. The server takes each once; one used from another browser only costs another proof. */
const counterKey = (e3Id: bigint, wallet: Address) => `crisp-signal:members-staging:${e3Id}:${wallet.toLowerCase()}`
const stagingCounter = {
  get: (e3Id: bigint, wallet: Address) => Number(localStorage.getItem(counterKey(e3Id, wallet)) ?? 0),
  set: (e3Id: bigint, wallet: Address, next: number) => localStorage.setItem(counterKey(e3Id, wallet), String(next)),
}

/** The server's configuration, once it is known to serve the program and the Aztec contract Ethereum names. */
async function loadMembersServerConfig() {
  const { crispServerUrl } = membersConfig()
  const [{ getRemoteInputConfig }, { program, aztecContract }] = await Promise.all([loadSdk(), loadMembersDeployment()])
  const config = await getRemoteInputConfig(crispServerUrl)
  if (config.kind !== 'aztec-list' || getAddress(config.program) !== program || BigInt(config.aztec_contract) !== BigInt(aztecContract)) {
    throw new Error('The CRISP server does not serve the voter-list program of this site.')
  }
  return config
}

let clientPromise: Promise<CrispAztecList> | undefined
/** The Aztec contract, for reads. */
function getListClient(): Promise<CrispAztecList> {
  clientPromise ??= (async () => {
    const [sdk, session, { aztecContract }] = await Promise.all([loadSdk(), getSession(), loadMembersDeployment()])
    return sdk.CrispAztecList.connect(session, aztecContract)
  })()
  clientPromise.catch(() => (clientPromise = undefined))
  return clientPromise
}

/** Loads what a ballot needs while the voter is still reading, so that the first one does not wait for it. */
export const warmUpListVoting = (paramSet: number) => Promise.all([ensureCircuits(paramSet), getListClient()])

/** The wallet signs with the key of the listed address, or the proof cannot be made: a contract wallet signs some other way. */
export const signerFor = (wallet: Address, sign: TypedDataSigner): TypedDataSigner => {
  return async (typedData) => {
    const signature = await sign(typedData)
    const signer = await recoverAddress({ hash: hashTypedData(typedData), signature }).catch(() => undefined)
    if (signer?.toLowerCase() !== wallet.toLowerCase()) {
      throw new Error('The signature is not from the listed address itself. Contract wallets, such as a Safe, cannot vote in this pilot.')
    }
    return signature
  }
}

/** The input this browser sent last for a poll with a wallet. Never the option chosen. */
export type MemberReceipt = { at: number; txHash: string; slot: Address; head: HeadStatus }

type Kind = 'vote' | 'mask'
const receiptKey = (kind: Kind, e3Id: bigint, wallet: Address) => `crisp-signal:members-${kind}:${e3Id}:${wallet.toLowerCase()}`

export const memberReceipt = {
  get(kind: Kind, e3Id: bigint, wallet: Address): MemberReceipt | undefined {
    const stored = localStorage.getItem(receiptKey(kind, e3Id, wallet))
    return stored ? (JSON.parse(stored) as MemberReceipt) : undefined
  },
  set(kind: Kind, e3Id: bigint, wallet: Address, receipt: MemberReceipt) {
    localStorage.setItem(receiptKey(kind, e3Id, wallet), JSON.stringify(receipt))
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
 * Casts one input for `slot` on Aztec: a vote signed by the slot's own wallet, or a mask, an empty ballot any listed voter can add.
 * The wallet signs twice for a vote (the ballot and the request to stage it) and once for a mask. Nothing the server says is taken on
 * trust: the committee key is checked against Ethereum's commitment before the ciphertext is sent to it, and the voter tree is the
 * board's own.
 */
export async function submitMemberInput({
  poll,
  census,
  wallet,
  slot,
  option,
  sign,
  onStep,
}: {
  poll: Pick<MembersPoll, 'e3Id' | 'program' | 'paramSet' | 'numOptions'>
  /** The voter list, already checked against the board's root. */
  census: Census
  wallet: Address
  slot: Address
  /** The chosen option, or undefined for a mask. */
  option: number | undefined
  sign: TypedDataSigner
  onStep: (step: MemberStep) => void
}): Promise<MemberReceipt> {
  const { e3Id, program } = poll
  const { crispServerUrl } = membersConfig()
  onStep('connecting')
  const [sdk, crisp, client, server] = await Promise.all([loadSdk(), loadCrispSdk(), getListClient(), loadMembersServerConfig()])
  const [root, aztecKey, committeeKeyCommitment, committeePublicKey] = await Promise.all([
    client.getCensusRoot(e3Id),
    client.getCommitteeKey(e3Id),
    sdk.getL1CommitteeKeyCommitment(membersClient, INTERFOLD_ADDRESS, e3Id),
    crisp.getRoundPublicKey(crispServerUrl, e3Id),
    ensureCircuits(poll.paramSet),
  ])
  if (root !== census.root) throw new Error("The voter tree of this round on Aztec is not the poll's, so ballots are not made for it.")
  if (!aztecKey || BigInt(aztecKey) !== BigInt(committeeKeyCommitment)) throw new Error('The committee key on Aztec is not the one Interfold published for this poll.')

  const signer = signerFor(wallet, sign)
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
          credits: sdk.LIST_CREDITS,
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
                  vote: Array.from({ length: poll.numOptions }, (_, i) => (i === option ? 1 : 0)),
                  sign: (typedData) => (onStep('signing'), signer(typedData)),
                },
          staging: {
            signer: { signTypedData: (typedData) => (onStep('staging'), signer(typedData)) },
            maxRequests: server.staging_max_requests,
            counter: stagingCounter.get(e3Id, wallet),
          },
          onProgress: () => onStep('proving'),
        })
        // Before the transaction proof makes its own WASM instance.
        .finally(() => Promise.all([releaseBallotProver(poll.paramSet), sdk.destroyStagingPassProver()]))
      stagingCounter.set(e3Id, wallet, args.stagingCounter + 1)
      onStep('sending')
      // Kept before the send: a transaction reported dropped may still land, and the next input needs these bytes if it does.
      await inputs.cache.set(e3Id, args.encryptedVote)
      // Each input is sent from an account of its own, so the sender ties no two of them together.
      const session: AztecSession = await transactionSession()
      try {
        return { txHash: (await new sdk.CrispAztecList(session, client.contract, client.interfold).cast(args)).txHash, args }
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
