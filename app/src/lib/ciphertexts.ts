import { keccak256, type Address, type Hex } from 'viem'

/*
 * The ciphertexts this browser staged, kept so that a re-vote does not depend on the server alone. A secure-8192 ciphertext is 369 kB,
 * so they live in IndexedDB as bytes (not hex in localStorage, whose 5 to 10 MB quota three to seven of them would fill). Entries are
 * keyed by poll AND slot, and only the newest one of each slot is kept (`keepOnly`): it is the only one a later input of this browser can
 * extend. The voter's own slot keeps its entry when they mask someone else's, which has its own; `clear` drops a closed poll's.
 */

const DB_NAME = 'crisp-signal-ciphertexts'
const STORE = 'ciphertexts'
const LEGACY_PREFIX = 'crisp-signal:ciphertext:v1:'

/** `<poll>:<slot>:` selects one slot's entries, `<poll>:` the whole poll's (a decimal id never contains a colon, so `1:` is not `12:`). */
const slotPrefix = (e3Id: bigint, slot: Address) => `${e3Id}:${slot.toLowerCase()}:`
const keyOf = (e3Id: bigint, slot: Address, hash: Hex) => `${slotPrefix(e3Id, slot)}${hash}`
const pollPrefix = (e3Id: bigint) => `${e3Id}:`

/** Where there is no IndexedDB (the unit tests): the same operations on a map. */
const memory = new Map<string, Uint8Array>()

let legacyPurged = false
/** An earlier version kept every ciphertext as hex in localStorage, for ever; they are not read any more and would fill the quota. */
function purgeLegacy() {
  if (legacyPurged || typeof localStorage === 'undefined') return
  legacyPurged = true
  for (const key of Object.keys(localStorage)) if (key.startsWith(LEGACY_PREFIX)) localStorage.removeItem(key)
}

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

const hasIndexedDb = () => typeof indexedDB !== 'undefined'

/** Deletes the keys under `prefix`, except `keep`. */
function deleteOthers(store: IDBObjectStore, prefix: string, keep?: string) {
  const cursor = store.openKeyCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`))
  cursor.onsuccess = () => {
    const at = cursor.result
    if (!at) return
    if (at.key !== keep) store.delete(at.primaryKey)
    at.continue()
  }
}

export const ciphertexts = {
  /** The bytes kept for this input, or undefined; they are checked against `hash` before anyone uses them. */
  get: async (e3Id: bigint, slot: Address, hash: Hex): Promise<Uint8Array | undefined> => {
    purgeLegacy()
    const key = keyOf(e3Id, slot, hash)
    try {
      const found = hasIndexedDb() ? ((await run('readonly', (store) => store.get(key))) as Uint8Array | undefined) : memory.get(key)
      return found && keccak256(found) === hash ? found : undefined
    } catch (error) {
      console.warn('Could not read the kept ciphertext', error)
      return undefined
    }
  },
  /** Keeps `ciphertext` as an input written to `slot`; a failure only costs the shortcut, the server can serve the head. */
  set: async (e3Id: bigint, slot: Address, ciphertext: Uint8Array): Promise<void> => {
    purgeLegacy()
    const key = keyOf(e3Id, slot, keccak256(ciphertext))
    try {
      if (hasIndexedDb()) await run('readwrite', (store) => store.put(ciphertext, key))
      else memory.set(key, ciphertext)
    } catch (error) {
      console.warn('Could not keep the ciphertext for re-votes', error)
    }
  },
  /** Drops everything kept for the slot except the input `hash` (nothing of the slot is kept when it is undefined); other slots are untouched. */
  keepOnly: (e3Id: bigint, slot: Address, hash?: Hex): Promise<void> => prune(slotPrefix(e3Id, slot), hash && keyOf(e3Id, slot, hash)),
  /** Everything kept for a poll that has closed: no input can extend a slot any more. */
  clear: (e3Id: bigint): Promise<void> => prune(pollPrefix(e3Id)),
}

async function prune(prefix: string, keep?: string): Promise<void> {
  try {
    if (hasIndexedDb()) await run('readwrite', (store) => deleteOthers(store, prefix, keep))
    else for (const key of memory.keys()) if (key.startsWith(prefix) && key !== keep) memory.delete(key)
  } catch (error) {
    console.warn('Could not prune the kept ciphertexts', error)
  }
}
