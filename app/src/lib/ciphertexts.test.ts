import { beforeEach, describe, expect, it, vi } from 'vitest'
import { keccak256 } from 'viem'
import { ciphertexts } from './ciphertexts'

const bytes = (n: number) => new Uint8Array(1000).fill(n)
const ME = '0x1111111111111111111111111111111111111111'
const THEM = '0x2222222222222222222222222222222222222222'

beforeEach(async () => {
  await ciphertexts.clear(1n)
  await ciphertexts.clear(2n)
})

describe('the ciphertexts kept for re-votes', () => {
  it('keeps only the newest of a slot and drops the rest, other polls untouched', async () => {
    await ciphertexts.set(1n, ME, bytes(1))
    await ciphertexts.set(1n, ME, bytes(2))
    await ciphertexts.set(2n, ME, bytes(3))
    await ciphertexts.keepOnly(1n, ME, keccak256(bytes(2)))
    expect(await ciphertexts.get(1n, ME, keccak256(bytes(1)))).toBeUndefined()
    expect(await ciphertexts.get(1n, ME, keccak256(bytes(2)))).toEqual(bytes(2))
    expect(await ciphertexts.get(2n, ME, keccak256(bytes(3)))).toEqual(bytes(3))
  })

  it('keeps the voter\'s own slot when they mask someone else\'s, and the other way round', async () => {
    await ciphertexts.set(1n, ME, bytes(1))
    await ciphertexts.set(1n, THEM, bytes(2))
    await ciphertexts.keepOnly(1n, THEM, keccak256(bytes(2)))
    expect(await ciphertexts.get(1n, ME, keccak256(bytes(1)))).toEqual(bytes(1))
    await ciphertexts.keepOnly(1n, THEM) // their input was superseded
    expect(await ciphertexts.get(1n, THEM, keccak256(bytes(2)))).toBeUndefined()
    expect(await ciphertexts.get(1n, ME, keccak256(bytes(1)))).toEqual(bytes(1))
  })

  it('only gives bytes back for the slot they were kept for', async () => {
    await ciphertexts.set(1n, ME, bytes(1))
    expect(await ciphertexts.get(1n, THEM, keccak256(bytes(1)))).toBeUndefined()
  })

  it('drops everything of a closed poll, every slot', async () => {
    await ciphertexts.set(1n, ME, bytes(1))
    await ciphertexts.set(1n, THEM, bytes(2))
    await ciphertexts.clear(1n)
    expect(await ciphertexts.get(1n, ME, keccak256(bytes(1)))).toBeUndefined()
    expect(await ciphertexts.get(1n, THEM, keccak256(bytes(2)))).toBeUndefined()
  })

  it('does not match a poll id that merely starts with the same digits', async () => {
    await ciphertexts.set(12n, ME, bytes(5))
    await ciphertexts.clear(1n)
    expect(await ciphertexts.get(12n, ME, keccak256(bytes(5)))).toEqual(bytes(5))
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
    await fresh.get(1n, ME, '0x00')
    vi.unstubAllGlobals()
    expect(Object.keys(fake)).toContain('crisp-signal:slot:1')
    expect(Object.keys(fake)).not.toContain('crisp-signal:ciphertext:v1:1:0xabc')
  })
})
