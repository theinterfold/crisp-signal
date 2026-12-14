/*
 * The local proof of a secure-8192 (paramSet 3) ballot: the two base proofs `cast` verifies, for a vote, a re-vote and a mask, proved
 * with the circuits of `@crisp-e3/sdk/secure-8192` and verified against their own verification keys. No poll of that set runs on
 * Sepolia (3 ciphernodes cannot run its DKG), so this is the check that the ballot path works for it.
 *
 * Heavy (about 6 GB of memory, a few minutes, the 128 MiB SRS from crs.aztec.network): `SECURE_PROVING=1 npx vitest run secureBallot`.
 * All five tests pass; on a loaded machine vitest may still add "Timeout calling onTaskUpdate" (its worker was busy proving and could not
 * report for a minute) and exit 1: that is vitest's own reporting, not a failed test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  destroyBBApi,
  finishBallotBaseProofs,
  finishMaskBaseProofs,
  generateBFVKeys,
  generateMerkleTree,
  getBaseVerificationKeys,
  getZeroVote,
  hashLeaf,
  prepareBallot,
  setCircuits,
  verifyBaseProofs,
  type BallotBaseProofs,
  type PreparedBallot,
} from '@crisp-e3/sdk'
import { loadCircuits } from '@crisp-e3/sdk/secure-8192'
import { keccak256, toHex } from 'viem'
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts'

/**
 * The hashes a `crisp_aztec` deployment for secure-8192 is constructed with (`encryptionVkHash`, `crispVkHash`): `cast` accepts only
 * proofs whose verification keys hash to them. Measured with bb.js in Chrome and WebKit and with the native Barretenberg of the mobile app.
 */
export const SECURE_8192_BASE_VK_HASHES = {
  encryption: '0x2d3310e93b6dbb75dce12dea382f47cac8b552cd26fe060390495c173bfeb28a',
  crisp: '0x057ee1af2d57713a105f42ae78b645861ee996ff505fbfea8671407b4dce11d7',
} as const

/** The CRISP server refuses a staged ciphertext of more than 1 MiB (`MAX_OBJECT_BYTES` of the data-availability crate). */
const MAX_OBJECT_BYTES = 1024 * 1024

type ProvedBallot = { prepared: PreparedBallot; proofs: BallotBaseProofs }

describe.skipIf(!process.env.SECURE_PROVING)('a secure-8192 ballot, proved locally', { timeout: 30 * 60_000 }, () => {
  const key = generatePrivateKey()
  const slot = privateKeyToAccount(key).address
  const credits = 1n
  const leaves = [1000n, hashLeaf(slot, credits), 1002n]
  const census = generateMerkleTree(leaves)
  let publicKey: Uint8Array

  beforeAll(async () => {
    setCircuits(await loadCircuits())
    publicKey = generateBFVKeys().publicKey
  })
  afterAll(() => destroyBBApi())

  const prove = async (ballot: { vote: number[] } | undefined, head?: { ciphertext: Uint8Array; index: number }): Promise<ProvedBallot> => {
    const inputs = {
      censusMode: 'merkle' as const,
      publicKey,
      slotAddress: slot,
      isMaskVote: !ballot,
      numOptions: 3,
      vote: ballot?.vote ?? getZeroVote(3),
      merkleLeaves: leaves,
      balance: credits,
    }
    const prepared = await prepareBallot(head ? { ...inputs, previousCiphertext: head.ciphertext, previousIndex: head.index } : inputs)
    const digest = keccak256(toHex(`secure-8192 ${Math.random()}`))
    const proofs = ballot
      ? await finishBallotBaseProofs(prepared, digest, await sign({ hash: digest, privateKey: key, to: 'hex' }), {})
      : await finishMaskBaseProofs(prepared, digest, {})

    return { prepared, proofs }
  }

  /** What `cast` checks: shapes, the links between the two proofs, the census root, the ciphertext commitment and the pinned keys. */
  const expectCastable = async ({ prepared, proofs }: ProvedBallot) => {
    for (const part of [proofs.encryption, proofs.crisp]) {
      expect(part.vkFields).toHaveLength(115)
      expect(part.proofFields).toHaveLength(410)
    }
    expect(proofs.encryption.publicInputs).toHaveLength(3)
    expect(proofs.crisp.publicInputs).toHaveLength(10)
    expect(proofs.encryption.publicInputs[1]).toBe(proofs.crisp.publicInputs[8])
    expect(proofs.encryption.publicInputs[2]).toBe(proofs.crisp.publicInputs[9])
    expect(BigInt(proofs.crisp.publicInputs[4])).toBe(census.root)
    expect(BigInt(proofs.crisp.publicInputs[7])).toBe(BigInt(prepared.ctCommitment))
    expect(proofs.encryption.vkHash).toBe(SECURE_8192_BASE_VK_HASHES.encryption)
    expect(proofs.crisp.vkHash).toBe(SECURE_8192_BASE_VK_HASHES.crisp)
    expect(prepared.encryptedVote.length).toBeLessThan(MAX_OBJECT_BYTES)
    expect(await verifyBaseProofs(proofs)).toBe(true)
  }

  it('pins the same verification keys the deployment is configured with', async () => {
    const keys = await getBaseVerificationKeys()
    expect(keys.encryption.vkHash).toBe(SECURE_8192_BASE_VK_HASHES.encryption)
    expect(keys.crisp.vkHash).toBe(SECURE_8192_BASE_VK_HASHES.crisp)
  })

  // One test per ballot: the proofs block the thread for tens of seconds, and vitest reports a worker that stays silent for a minute as
  // an error. The three build on each other, in order.
  let vote: ProvedBallot
  let revote: ProvedBallot

  it('proves a vote', async () => {
    vote = await prove({ vote: [1, 0, 0] })
    await expectCastable(vote)
    expect(vote.prepared.parentIndexPlusOne).toBe(0)
  })

  it('proves a re-vote over it', async () => {
    revote = await prove({ vote: [0, 1, 0] }, { ciphertext: vote.prepared.encryptedVote, index: 4 })
    await expectCastable(revote)
    expect(revote.prepared.parentIndexPlusOne).toBe(5)
  })

  it('proves a mask over that', async () => {
    const mask = await prove(undefined, { ciphertext: revote.prepared.encryptedVote, index: 5 })
    await expectCastable(mask)
    expect(mask.prepared.parentIndexPlusOne).toBe(6)
    expect(mask.prepared.encryptedVote).not.toEqual(revote.prepared.encryptedVote)
  })

  it('has keys that differ from the other preset, whose hashes the Sepolia deployment holds', () => {
    expect(vote.prepared.encryptedVote.length).toBeGreaterThan(300_000)
    expect(vote.proofs.encryption.vkHash).not.toBe('0x0e3125146d5c11b54cd466942d48661d73cf3e4b987ab5c5c6cd8d736747805b')
    expect(vote.proofs.crisp.vkHash).not.toBe('0x1bfc0bf296db462aa99f853566cadea70e63856f800d156616d1c52539a92a51')
  })
})
