import { beforeEach, describe, expect, it, vi } from 'vitest'
import { keccak256 } from 'viem'
import { ciphertexts } from './ciphertexts'

const bytes = (n: number) => new Uint8Array(1000).fill(n)

beforeEach(async () => {
  await ciphertexts.clear(1n)
  await ciphertexts.clear(2n)
})

describe('the ciphertexts kept for re-votes', () => {
  it('keeps only the newest of a poll and drops the rest, other polls untouched', async () => {
    await ciphertexts.set(1n, bytes(1))
    await ciphertexts.set(1n, bytes(2))
    await ciphertexts.set(2n, bytes(3))
    await ciphertexts.keepOnly(1n, keccak256(bytes(2)))
    expect(await ciphertexts.get(1n, keccak256(bytes(1)))).toBeUndefined()
    expect(await ciphertexts.get(1n, keccak256(bytes(2)))).toEqual(bytes(2))
    expect(await ciphertexts.get(2n, keccak256(bytes(3)))).toEqual(bytes(3))
  })

  it('drops everything of a closed poll', async () => {
    await ciphertexts.set(1n, bytes(1))
    await ciphertexts.clear(1n)
    expect(await ciphertexts.get(1n, keccak256(bytes(1)))).toBeUndefined()
  })

  it('does not match a poll id that merely starts with the same digits', async () => {
    await ciphertexts.set(12n, bytes(5))
    await ciphertexts.clear(1n)
    expect(await ciphertexts.get(12n, keccak256(bytes(5)))).toEqual(bytes(5))
    await ciphertexts.clear(12n)
  })

  it('removes the hex copies an earlier version left in localStorage', async () => {
    const fake: Record<string, unknown> = {
      'crisp-signal:ciphertext:v1:1:0xabc': '0x00',
      'crisp-signal:slot:1': 'keep',
      removeItem: (key: string) => delete fake[key],
    }
    vi.stubGlobal('localStorage', fake)
    vi.resetModules()
    const fresh = (await import('./ciphertexts')).ciphertexts
    await fresh.get(1n, '0x00')
    vi.unstubAllGlobals()
    expect(Object.keys(fake)).toContain('crisp-signal:slot:1')
    expect(Object.keys(fake)).not.toContain('crisp-signal:ciphertext:v1:1:0xabc')
  })
})
