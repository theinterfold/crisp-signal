import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bytesToHex, keccak256 } from 'viem'
import { ciphertexts } from './ciphertexts'

const bytes = (n: number) => new Uint8Array(1000).fill(n)
const ME = '0x1111111111111111111111111111111111111111'
const THEM = '0x2222222222222222222222222222222222222222'

beforeEach(async () => {
  await ciphertexts.clear(1n)
  await ciphertexts.clear(2n)
})

describe('the ciphertexts kept for re-votes', () => {
  it('drops one input and nothing else: a newer head and the other slots stay', async () => {
    await ciphertexts.set(1n, ME, bytes(1)) // the parent a cast extended
    await ciphertexts.set(1n, ME, bytes(2)) // a newer head, say from another tab
    await ciphertexts.set(1n, THEM, bytes(3))
    await ciphertexts.set(2n, ME, bytes(4))
    await ciphertexts.remove(1n, ME, keccak256(bytes(1)))
    expect(await ciphertexts.get(1n, ME, keccak256(bytes(1)))).toBeUndefined()
    expect(await ciphertexts.get(1n, ME, keccak256(bytes(2)))).toEqual(bytes(2))
    expect(await ciphertexts.get(1n, THEM, keccak256(bytes(3)))).toEqual(bytes(3))
    expect(await ciphertexts.get(2n, ME, keccak256(bytes(4)))).toEqual(bytes(4))
  })

  it('keeps the voter\'s own slot when they mask someone else\'s, and the other way round', async () => {
    await ciphertexts.set(1n, ME, bytes(1))
    await ciphertexts.set(1n, THEM, bytes(2))
    await ciphertexts.remove(1n, THEM, keccak256(bytes(2))) // their input was superseded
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

  describe('what an earlier version kept in localStorage', () => {
    const legacyKey = (id: bigint, hash: string) => `crisp-signal:ciphertext:v1:${id}:${hash}`
    const storage = (entries: Record<string, string>) => {
      const fake: Record<string, unknown> = {
        ...entries,
        getItem: (key: string) => (typeof fake[key] === 'string' ? (fake[key] as string) : null),
        removeItem: (key: string) => delete fake[key],
      }
      vi.stubGlobal('localStorage', fake)
      return fake
    }
    const fresh = async () => {
      vi.resetModules()
      return (await import('./ciphertexts')).ciphertexts
    }
    afterEach(() => vi.unstubAllGlobals())

    it('is moved to the store, verified, and deleted from localStorage only once the store has it', async () => {
      const hash = keccak256(bytes(7))
      const fake = storage({ [legacyKey(1n, hash)]: bytesToHex(bytes(7)), 'crisp-signal:slot:1': 'keep' })
      const store = await fresh()
      // Found for whatever slot asks: an entry of the old format has no slot, and the hash says what it is.
      expect(await store.get(1n, THEM, hash)).toEqual(bytes(7))
      expect(Object.keys(fake)).not.toContain(legacyKey(1n, hash))
      expect(Object.keys(fake)).toContain('crisp-signal:slot:1')
      // Now it is in the store (and no longer in localStorage): it is still found, and a closed poll clears it.
      expect(await store.get(1n, ME, hash)).toEqual(bytes(7))
      await store.clear(1n)
      expect(await store.get(1n, ME, hash)).toBeUndefined()
    })

    it('stays in localStorage, and is still served, when the store cannot be written', async () => {
      const hash = keccak256(bytes(8))
      const fake = storage({ [legacyKey(1n, hash)]: bytesToHex(bytes(8)) })
      const original = globalThis.indexedDB
      vi.stubGlobal('indexedDB', { open: () => { throw new Error('storage refused') } })
      const store = await fresh()
      expect(await store.get(1n, ME, hash)).toEqual(bytes(8))
      expect(Object.keys(fake)).toContain(legacyKey(1n, hash))
      vi.stubGlobal('indexedDB', original)
    })

    it('drops an entry that does not hash to its key', async () => {
      const hash = keccak256(bytes(9))
      const fake = storage({ [legacyKey(1n, hash)]: bytesToHex(bytes(10)) })
      const store = await fresh()
      expect(await store.get(1n, ME, hash)).toBeUndefined()
      expect(Object.keys(fake)).not.toContain(legacyKey(1n, hash))
    })
  })
})
