import { describe, expect, it } from 'vitest'
import { assertDeployedForPreset } from './vkHashes'

const ENCRYPTION = 0x2d3310e93b6dbb75dce12dea382f47cac8b552cd26fe060390495c173bfeb28an
const CRISP = 0x057ee1af2d57713a105f42ae78b645861ee996ff505fbfea8671407b4dce11d7n
// The SDK reports key hashes as 0x-prefixed, zero-padded 32-byte hex; the contract hands back field elements as bigints.
const proofs = {
  encryption: { vkHash: '0x2d3310e93b6dbb75dce12dea382f47cac8b552cd26fe060390495c173bfeb28a' },
  crisp: { vkHash: '0x057ee1af2d57713a105f42ae78b645861ee996ff505fbfea8671407b4dce11d7' },
}

describe('assertDeployedForPreset', () => {
  it('accepts the deployed hashes, whatever the padding of the proof hash', () => {
    expect(() => assertDeployedForPreset({ encryption: ENCRYPTION, crisp: CRISP }, proofs)).not.toThrow()
    // The leading zero byte of the crisp hash is dropped by bigint, kept by hex.
    expect(() => assertDeployedForPreset({ encryption: ENCRYPTION, crisp: CRISP }, { ...proofs, crisp: { vkHash: `0x00${proofs.crisp.vkHash.slice(2)}` } })).not.toThrow()
  })

  it('refuses a proof of the other preset, on either circuit', () => {
    const insecure = { encryption: 0x0e3125146d5c11b54cd466942d48661d73cf3e4b987ab5c5c6cd8d736747805bn, crisp: 0x1bfc0bf296db462aa99f853566cadea70e63856f800d156616d1c52539a92a51n }
    expect(() => assertDeployedForPreset(insecure, proofs)).toThrow(/not the ones its Aztec contract was deployed for/)
    expect(() => assertDeployedForPreset({ encryption: ENCRYPTION, crisp: insecure.crisp }, proofs)).toThrow()
    expect(() => assertDeployedForPreset({ encryption: insecure.encryption, crisp: CRISP }, proofs)).toThrow()
  })
})
