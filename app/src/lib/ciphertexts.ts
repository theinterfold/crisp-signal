import { hexToBytes, keccak256, type Address, type Hex } from 'viem'

/*
 * The ciphertexts this browser staged, kept so that a re-vote does not depend on the server alone. A secure-8192 ciphertext is 369 kB,
 * so they live in IndexedDB as bytes (not hex in localStorage, whose 5 to 10 MB quota three to seven of them would fill). Entries are
 * keyed by poll AND slot. An entry is only ever removed for a reason about that input itself: `remove` drops the one a cast has extended
 * (its parent) or the one that turned out superseded, never "everything else", so a newer head or an unresolved cast of another tab
 * survives, and a mask on another slot never touches the voter's own. `clear` drops a closed poll's. A poll takes at most as many
 * entries per slot as the server allows casts (16), and they are only left behind by casts that never landed.
 */

const DB_NAME = 'crisp-signal-ciphertexts'
const STORE = 'ciphertexts'
const LEGACY_PREFIX = 'crisp-signal:ciphertext:v1:'

/** `<poll>:<slot>:` selects one slot's entries, `<poll>:` the whole poll's (a decimal id never contains a colon, so `1:` is not `12:`). */
const slotPrefix = (e3Id: bigint, slot: Address) => `${e3Id}:${slot.toLowerCase()}:`
const keyOf = (e3Id: bigint, slot: Address, hash: Hex) => `${slotPrefix(e3Id, slot)}${hash}`
const pollPrefix = (e3Id: bigint) => `${e3Id}:`
/** Where the entries an earlier version kept in localStorage go: they carry no slot, and are found by their hash whatever the slot. */
const LEGACY_SLOT = 'legacy'
const legacyKey = (e3Id: bigint, hash: Hex) => `${pollPrefix(e3Id)}${LEGACY_SLOT}:${hash}`

/** Where there is no IndexedDB (the unit tests): the same operations on a map. */
const memory = new Map<string, Uint8Array>()

const hasIndexedDb = () => typeof indexedDB !== 'undefined'

async function put(key: string, ciphertext: Uint8Array): Promise<void> {
  if (hasIndexedDb()) await run('readwrite', (store) => store.put(ciphertext, key))
  else memory.set(key, ciphertext)
}

let migration: Promise<void> | undefined
/**
 * An earlier version kept every ciphertext as hex in localStorage, for ever. Each one is verified against the hash in its key and moved
 * to the store first, and its localStorage copy is deleted only once the store has it: a failed write leaves it where it was, and a
 * re-vote can still use it. An entry that does not hash to its key is garbage and is dropped.
 */
const migrateLegacy = (): Promise<void> =>
  (migration ??= (async () => {
    if (typeof localStorage === 'undefined') return
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(LEGACY_PREFIX)) continue
      try {
        const [id, hash] = key.slice(LEGACY_PREFIX.length).split(':')
        const hex = localStorage.getItem(key)
        if (!/^\d+$/.test(id ?? '') || !/^0x[0-9a-f]{64}$/.test(hash ?? '') || !hex) {
          localStorage.removeItem(key)
          continue
        }
        const bytes = hexToBytes(hex as Hex)
        if (keccak256(bytes) !== hash) {
          localStorage.removeItem(key)
          continue
        }
        await put(legacyKey(BigInt(id), hash as Hex), bytes)
        localStorage.removeItem(key)
      } catch (error) {
        console.warn('Could not move a kept ciphertext to the new store; it stays where it is', error)
      }
    }
  })())

let opened: Promise<IDBDatabase> | undefined
const database = () =>
  (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }))

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await database()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode)
    const request = work(transaction.objectStore(STORE))
    transaction.oncomplete = () => resolve(request ? request.result : undefined)
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

/** Deletes the keys under `prefix`. */
function deleteUnder(store: IDBObjectStore, prefix: string) {
  const cursor = store.openKeyCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`))
  cursor.onsuccess = () => {
    const at = cursor.result
    if (!at) return
    store.delete(at.primaryKey)
    at.continue()
  }
}

export const ciphertexts = {
  /** The bytes kept for this input of this slot (or carried over from an earlier version), or undefined; they are checked against `hash`. */
  get: async (e3Id: bigint, slot: Address, hash: Hex): Promise<Uint8Array | undefined> => {
    await migrateLegacy()
    for (const key of [keyOf(e3Id, slot, hash), legacyKey(e3Id, hash)]) {
      try {
        const found = hasIndexedDb() ? ((await run('readonly', (store) => store.get(key))) as Uint8Array | undefined) : memory.get(key)
        if (found && keccak256(found) === hash) return found
      } catch (error) {
        console.warn('Could not read the kept ciphertext', error)
      }
    }
    // A copy the migration could not move is still where the earlier version put it.
    const legacy = typeof localStorage === 'undefined' ? null : localStorage.getItem(`${LEGACY_PREFIX}${e3Id}:${hash}`)
    const bytes = legacy ? hexToBytes(legacy as Hex) : undefined
    return bytes && keccak256(bytes) === hash ? bytes : undefined
  },
  /** Keeps `ciphertext` as an input written to `slot`; a failure only costs the shortcut, the server can serve the head. */
  set: async (e3Id: bigint, slot: Address, ciphertext: Uint8Array): Promise<void> => {
    await migrateLegacy()
    try {
      await put(keyOf(e3Id, slot, keccak256(ciphertext)), ciphertext)
    } catch (error) {
      console.warn('Could not keep the ciphertext for re-votes', error)
    }
  },
  /** Drops one input's ciphertext: the head a newer input of this slot has extended, or one that turned out superseded. Nothing else. */
  remove: async (e3Id: bigint, slot: Address, hash: Hex): Promise<void> => {
    const key = keyOf(e3Id, slot, hash)
    try {
      if (hasIndexedDb()) await run('readwrite', (store) => void store.delete(key))
      else memory.delete(key)
    } catch (error) {
      console.warn('Could not drop a kept ciphertext', error)
    }
  },
  /** Everything kept for a poll that has closed: no input can extend a slot any more. */
  clear: async (e3Id: bigint): Promise<void> => {
    await migrateLegacy()
    const prefix = pollPrefix(e3Id)
    try {
      if (hasIndexedDb()) await run('readwrite', (store) => deleteUnder(store, prefix))
      else for (const key of memory.keys()) if (key.startsWith(prefix)) memory.delete(key)
    } catch (error) {
      console.warn('Could not clear the kept ciphertexts', error)
    }
  },
}
