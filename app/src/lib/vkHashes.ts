import type { CrispAztec } from '@crisp-e3/aztec/passport'

/**
 * `cast` accepts only proofs whose verification keys hash to the two values the contract was deployed with, one pair per BFV preset
 * (`Config.{encryption,crisp}_vk_hash`). Comparing them with the proofs just made finds a poll whose preset does not match its Aztec
 * deployment before a staging pass (which is spent) and the transaction.
 */
export type DeployedVkHashes = { encryption: bigint; crisp: bigint }

/** `get_config` hands field elements back as bigints, hex strings or `Fr`-like objects, depending on the client build. */
type FieldLike = bigint | string | { toBigInt(): bigint }
const toBigint = (value: FieldLike): bigint => (typeof value === 'object' ? value.toBigInt() : BigInt(value))

/** Reads the hashes the contract was deployed with. Done with the other reads, before any proof, so a failed read costs no proving. */
export async function readDeployedVkHashes(client: CrispAztec): Promise<DeployedVkHashes> {
  const { result } = await client.contract.methods.get_config().simulate({ from: client.session.address })
  const config = result as { encryption_vk_hash: FieldLike; crisp_vk_hash: FieldLike }
  return { encryption: toBigint(config.encryption_vk_hash), crisp: toBigint(config.crisp_vk_hash) }
}

/** Throws unless both proofs' key hashes (`0x` hex, as the SDK reports them) are the deployed ones. Synchronous: nothing to fail after proving. */
export function assertDeployedForPreset(deployed: DeployedVkHashes, proofs: { encryption: { vkHash: string }; crisp: { vkHash: string } }): void {
  if (deployed.encryption !== BigInt(proofs.encryption.vkHash) || deployed.crisp !== BigInt(proofs.crisp.vkHash)) {
    throw new Error(
      "The circuits this poll's parameter set is proved with are not the ones its Aztec contract was deployed for, so the contract would reject the ballot. Nothing was staged or sent.",
    )
  }
}
