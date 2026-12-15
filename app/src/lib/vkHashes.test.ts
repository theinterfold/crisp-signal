import { describe, expect, it } from 'vitest'
import { BASE_VK_HASHES } from './baseVkHashes'
import { assertDeployedForPreset } from './vkHashes'

const SECURE = BASE_VK_HASHES['secure-8192']
const INSECURE = BASE_VK_HASHES['insecure-64']
const ENCRYPTION = BigInt(SECURE.encryption)
const CRISP = BigInt(SECURE.crisp)
// The SDK reports key hashes as 0x-prefixed, zero-padded 32-byte hex; the contract hands back field elements as bigints.
const proofs = { encryption: { vkHash: SECURE.encryption }, crisp: { vkHash: SECURE.crisp } }

describe('assertDeployedForPreset', () => {
  it('accepts the deployed hashes, whatever the padding of the proof hash', () => {
    expect(() => assertDeployedForPreset({ encryption: ENCRYPTION, crisp: CRISP }, proofs)).not.toThrow()
    // The leading zero byte of the crisp hash is dropped by bigint, kept by hex.
    expect(() => assertDeployedForPreset({ encryption: ENCRYPTION, crisp: CRISP }, { ...proofs, crisp: { vkHash: `0x00${proofs.crisp.vkHash.slice(2)}` } })).not.toThrow()
  })

  it('refuses a proof of the other preset, on either circuit', () => {
    const insecure = { encryption: BigInt(INSECURE.encryption), crisp: BigInt(INSECURE.crisp) }
    expect(() => assertDeployedForPreset(insecure, proofs)).toThrow(/not the ones its Aztec contract was deployed for/)
    expect(() => assertDeployedForPreset({ encryption: ENCRYPTION, crisp: insecure.crisp }, proofs)).toThrow()
    expect(() => assertDeployedForPreset({ encryption: insecure.encryption, crisp: CRISP }, proofs)).toThrow()
  })
})
