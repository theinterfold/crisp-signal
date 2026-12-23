import type { InputIdentity, SubmissionStage } from '@crisp-e3/sdk'
import { hashTypedData, recoverAddress, type Address, type Hex } from 'viem'
import { CHAIN, INTERFOLD_ADDRESS } from '../config'
import { loadCrispSdk } from './aztec'
import { ensureCircuits } from './circuits'
import { membersConfig, type MembersPoll, type VoterList } from './members'

export type MemberStep = 'encrypting' | 'signing' | 'proving' | 'sending' | 'confirming'

/** The EIP-712 ballot `CRISPProgram.ballotDigest` hashes. It names the ciphertext, so what a wallet shows says nothing of the choice. */
export const ballotTypedData = (program: Address, message: { e3Id: bigint; slot: Address; ciphertextCommitment: Hex }) =>
  ({
    domain: { name: 'CRISP', version: '1', chainId: CHAIN.id, verifyingContract: program },
    types: {
      Ballot: [
        { name: 'e3Id', type: 'uint256' },
        { name: 'slot', type: 'address' },
        { name: 'ciphertextCommitment', type: 'bytes32' },
      ],
    },
    primaryType: 'Ballot',
    message,
  }) as const

export type BallotTypedData = ReturnType<typeof ballotTypedData>

/** The CRISP server keeps the ciphertext and commits the ballot on Ethereum; how it stands is asked again on every visit. */
export type MemberReceipt = { jobId: string; input: InputIdentity; at: number }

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

/** How long to wait for the server to commit a ballot, or to hand the commitment to the voter's wallet. */
const COMMIT_WAIT_MS = 5 * 60_000
const COMMIT_POLL_MS = 5_000

/**
 * Makes one input for `slot` and hands it to the CRISP server: a vote signed by the slot's own wallet, or a mask, an empty ballot
 * anyone can add. Nothing the server says is taken on trust: the root it posted must be the board's, which `list` was checked against,
 * and the committee key must match the commitment on Ethereum (encrypting to another would let its owner read the ballot).
 */
export async function submitMemberInput({
  poll,
  list,
  slot,
  option,
  sign,
  commit,
  onAccepted,
  onStep,
}: {
  poll: MembersPoll
  list: VoterList
  slot: Address
  /** The chosen option, or undefined for a mask. */
  option: number | undefined
  sign: (ballot: BallotTypedData) => Promise<Hex>
  /** Sends the commitment from the voter's wallet, when the server's relay does not. */
  commit: (payload: Hex) => Promise<void>
  /** The server has the ballot: from here on it is followed by its receipt, even if this page closes or a later step fails. */
  onAccepted: (receipt: MemberReceipt) => void
  onStep: (step: MemberStep) => void
}): Promise<void> {
  const { crispServerUrl, rpcUrl } = membersConfig()
  onStep('encrypting')
  await ensureCircuits(poll.paramSet)
  const sdk = await loadCrispSdk()

  if (poll.postedRoot !== poll.committedRoot) {
    throw new Error("The voter tree posted for this poll does not match its voter list, so ballots are not made for it.")
  }
  const [publicKey, params, head] = await Promise.all([
    sdk.getRoundPublicKey(crispServerUrl, poll.e3Id),
    sdk.getRoundBfvParams({ interfoldAddress: INTERFOLD_ADDRESS, e3Id: poll.e3Id, chainId: CHAIN.id, rpcUrl }),
    sdk.getPreviousCiphertext(crispServerUrl, poll.e3Id, slot),
  ])
  if (!sdk.isCommitteeKeyAuthentic(publicKey, poll.committeeCommitment, params)) {
    throw new Error("The committee key the server returned does not match the poll's on-chain commitment.")
  }

  const isMaskVote = option === undefined
  const ballot = {
    vote: Array.from({ length: poll.numOptions }, (_, i) => (i === option ? 1 : 0)),
    publicKey,
    slotAddress: slot,
    isMaskVote,
    numOptions: poll.numOptions,
    censusMode: 'merkle' as const,
    balance: 1n,
    merkleLeaves: list.leaves,
  }
  const prepared = await sdk.prepareBallot(head ? { ...ballot, previousCiphertext: head.ciphertext, previousIndex: head.index } : ballot)
  const typed = ballotTypedData(poll.program, { e3Id: poll.e3Id, slot, ciphertextCommitment: prepared.ctCommitment })
  const digest = hashTypedData(typed)

  let proof
  if (isMaskVote) {
    onStep('proving')
    proof = await sdk.finishMaskProof(prepared, digest)
  } else {
    onStep('signing')
    const signature = await sign(typed)
    // The proof checks an ECDSA signature of the listed address itself. A contract wallet signs some other way.
    const signer = await recoverAddress({ hash: digest, signature }).catch(() => undefined)
    if (signer?.toLowerCase() !== slot.toLowerCase()) {
      throw new Error('The signature is not from the listed address itself. Contract wallets, such as a Safe, cannot vote in this pilot.')
    }
    onStep('proving')
    proof = await sdk.finishBallotProof(prepared, digest, signature)
  }

  onStep('sending')
  const encodedProof = sdk.encodeSolidityProof(proof)
  let job = await sdk.broadcastVote(crispServerUrl, { e3Id: poll.e3Id, encodedProof })
  const jobId = job.job_id
  if (job.status === 'failed_broadcast' || !jobId) throw new Error(job.message ?? 'The CRISP server did not take the ballot.')
  onAccepted({ jobId, input: sdk.decodeInputIdentity(encodedProof), at: Date.now() })

  onStep('confirming')
  const deadline = Date.now() + COMMIT_WAIT_MS
  while (job.status === 'pending_commitment' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, COMMIT_POLL_MS))
    // A failed read decides nothing: the job is on the server either way.
    job = await sdk.getVoteAvailability(crispServerUrl, jobId).catch(() => job)
  }
  if (job.status === 'failed_broadcast') throw new Error(job.message ?? 'The CRISP server could not commit the ballot.')
  // The relay pays for a limited number of inputs. Past that the voter's wallet sends the commitment, which costs it gas.
  if (job.status === 'ready_for_commitment' && job.encoded_proof) await commit(job.encoded_proof as Hex)
}

/** `commitment` is there while the server waits for the voter's wallet to send it. */
export type MemberInputStatus = { stage: SubmissionStage; retryOffered: boolean; commitment?: Hex }

/** Where a submitted input stands: committed, chosen for its slot, published, counted. */
export async function memberInputStatus(poll: Pick<MembersPoll, 'e3Id' | 'closesAt'>, { jobId, input }: MemberReceipt): Promise<MemberInputStatus> {
  const { crispServerUrl } = membersConfig()
  const sdk = await loadCrispSdk()
  const [job, selection] = await Promise.all([
    sdk.getVoteAvailability(crispServerUrl, jobId).catch(() => undefined),
    sdk.getInputSelection(crispServerUrl, poll.e3Id, input),
  ])
  const status = sdk.getSubmissionStage({ availability: job?.status ?? null, selection: selection ?? null, now: Math.floor(Date.now() / 1000), commitmentDeadline: poll.closesAt })
  return job?.status === 'ready_for_commitment' && job.encoded_proof ? { ...status, commitment: job.encoded_proof as Hex } : status
}
