import type { Hex } from 'viem'

/**
 * What this browser keeps for a voter and cannot rebuild: the slot key of each poll, and how many staging passes
 * each slot key has used in each poll (one counter per poll, because each poll has one slot key). The server accepts a pass counter
 * once, so a restore that forgot the counters would stage with spent ones and be refused (`The staging pass was already used`) until it
 * had walked past all of them.
 */
/** The persistent Aztec account earlier versions kept. Nothing uses it any more (every transaction is sent from a fresh account): it is erased on load and not backed up. */
export const ACCOUNT_KEY = 'crisp-signal:aztec-account:v1'
export const SLOT_KEY_PREFIX = 'crisp-signal:slot-key:v1:'
export const STAGING_COUNTER_PREFIX = 'crisp-signal:staging-counter:v1:'
export const slotKeyKey = (e3Id: bigint) => `${SLOT_KEY_PREFIX}${e3Id}`
export const stagingCounterKey = (e3Id: bigint) => `${STAGING_COUNTER_PREFIX}${e3Id}`

/** The part of `Storage` the backup needs, so it can be tested without a browser. */
export type BackupStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

const HEX_32 = /^0x[0-9a-fA-F]{64}$/
// What the keys must be, so a file that passes is one the app can use: viem refuses an out-of-range private key when the page renders, and
// `Fr`/`Fq.fromHexString` throw when the Aztec session starts, and neither is repaired by reloading.
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const isHexBelow = (value: unknown, bound: bigint, nonZero = false): boolean =>
  typeof value === 'string' && HEX_32.test(value) && BigInt(value) < bound && (!nonZero || BigInt(value) !== 0n)
/** A poll id as the app writes it: decimal digits, no leading zeros. A file spelling one another way ("07") is refused, so no poll can appear twice. */
const POLL_ID = /^(0|[1-9]\d*)$/

/** The slot key this browser holds for a poll, if it is one the app can use: anything else is as good as no key, and a restore may take its place. */
const heldKey = (storage: BackupStorage, id: string): string | null => {
  const stored = storage.getItem(slotKeyKey(BigInt(id)))
  return isHexBelow(stored, SECP256K1_ORDER, true) ? stored : null
}

/** Every secret this browser holds for the app, as JSON the voter can keep. */
export function exportSecrets(storage: BackupStorage = localStorage): string {
  const slotKeys: Record<string, string> = {}
  const stagingCounters: Record<string, number> = {}
  for (let i = 0; i < storage.length; i++) {
    const name = storage.key(i)
    if (!name) continue
    if (name.startsWith(SLOT_KEY_PREFIX)) slotKeys[name.slice(SLOT_KEY_PREFIX.length)] = storage.getItem(name)!
    else if (name.startsWith(STAGING_COUNTER_PREFIX)) {
      const used = Number(storage.getItem(name))
      if (Number.isInteger(used) && used > 0) stagingCounters[name.slice(STAGING_COUNTER_PREFIX.length)] = used
    }
  }
  return JSON.stringify({ slotKeys, stagingCounters }, null, 2)
}

export type RestoreSummary = {
  /** Polls (canonical ids) whose slot key the browser did not hold and now does. */
  restored: string[]
  stagingCounters: number
  /** Polls (canonical ids) whose backed-up slot key differs from the one this browser holds and was not told to replace: the browser's is kept. */
  conflicts: string[]
  /** Polls whose slot key was replaced by the backup's, as asked. */
  replaced: string[]
}

/** A poll where the backup and this browser hold different slot keys. */
export type RestoreConflict = { e3Id: string; existing: Hex; backup: Hex }

type ParsedBackup = { slotKeys: (readonly [string, Hex])[]; counters: (readonly [string, number])[] }

/** Reads a backup file, and refuses anything the app could not use (malformed keys, non-canonical or repeated poll ids), before anything is written. An old file's `aztecAccount` is accepted and ignored. */
function parseBackup(json: string): ParsedBackup {
  let backup: { slotKeys?: unknown; stagingCounters?: unknown }
  try {
    backup = JSON.parse(json)
  } catch {
    throw new Error('This is not a backup file: it is not valid JSON.')
  }
  if (typeof backup !== 'object' || backup === null || Array.isArray(backup)) throw new Error('This is not a backup file.')

  const records = (value: unknown, what: string): [string, unknown][] => {
    if (value === undefined || value === null) return []
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`The backup's ${what} are malformed.`)
    return Object.entries(value)
  }
  const slotKeys = records(backup.slotKeys, 'slot keys').map(([id, key]) => {
    if (!POLL_ID.test(id) || !isHexBelow(key, SECP256K1_ORDER, true)) throw new Error(`The backup's slot key for poll ${id} is malformed.`)
    return [id, key as Hex] as const
  })
  const counters = records(backup.stagingCounters, 'staging counters').map(([id, used]) => {
    if (!POLL_ID.test(id) || typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) {
      throw new Error(`The backup's staging counter for poll ${id} is malformed.`)
    }
    return [id, used] as const
  })
  return { slotKeys, counters }
}

/** The polls where the file's slot key is not the one this browser holds: {@link importSecrets} keeps the browser's unless it is told to replace it. */
export function restoreConflicts(json: string, storage: BackupStorage = localStorage): RestoreConflict[] {
  const conflicts: RestoreConflict[] = []
  for (const [e3Id, backup] of parseBackup(json).slotKeys) {
    const existing = heldKey(storage, e3Id)
    if (existing !== null && existing.toLowerCase() !== backup.toLowerCase()) conflicts.push({ e3Id, existing: existing as Hex, backup })
  }
  return conflicts
}

/**
 * Restores a backup made by {@link exportSecrets} into a browser. It never replaces what the browser already holds unless asked: a different
 * slot key is reported in `conflicts` and kept, because overwriting it could orphan a registration; the polls named in `replace` take the
 * backup's key, and with it the backup's staging counter (the browser's counted the passes of the key that is gone). Otherwise a staging
 * counter only ever moves up (the larger of the two wins), so restoring an old backup cannot make the browser reuse a pass. Backups made
 * before counters were included restore the same way, without them; one that carries an Aztec account (`aztecAccount`) restores its slot
 * keys and counters and ignores the account.
 */
export function importSecrets(json: string, storage: BackupStorage = localStorage, replace: ReadonlySet<string> = new Set()): RestoreSummary {
  // Check everything before writing anything, so a bad file changes nothing.
  const { slotKeys, counters } = parseBackup(json)
  const summary: RestoreSummary = { restored: [], stagingCounters: 0, conflicts: [], replaced: [] }
  const conflicting = new Set<string>()
  for (const [id, key] of slotKeys) {
    const existing = heldKey(storage, id)
    if (existing === null) {
      storage.setItem(slotKeyKey(BigInt(id)), key)
      summary.restored.push(id)
    } else if (existing.toLowerCase() !== key.toLowerCase()) {
      if (replace.has(id)) {
        storage.setItem(slotKeyKey(BigInt(id)), key)
        storage.removeItem(stagingCounterKey(BigInt(id)))
        summary.replaced.push(id)
      } else {
        summary.conflicts.push(id)
        // The counters count the passes of the backup's slot key; the browser keeps another.
        conflicting.add(id)
      }
    }
  }
  for (const [id, used] of counters) {
    if (conflicting.has(id)) continue
    const current = Number(storage.getItem(stagingCounterKey(BigInt(id))) ?? 0)
    if (Number.isInteger(current) && current >= used) continue
    storage.setItem(stagingCounterKey(BigInt(id)), String(used))
    summary.stagingCounters++
  }
  return summary
}

/** What {@link restoreBackup} asks of its caller. */
export type RestoreChoices = {
  /** Whether this browser's slot key of a poll is replaced by the backup's. */
  decide: (conflict: RestoreConflict) => Promise<boolean>
  /** Saves a copy of what this browser holds before any key is replaced (a download). */
  keepCopy: (filename: string, json: string) => void
}

/**
 * A restore that can replace keys: asks `decide` for each conflict, and if any is to be replaced it first has `keepCopy` save everything this
 * browser holds (same format as {@link exportSecrets}), so a replaced key is never lost. Nothing is written before a bad file is refused.
 */
export async function restoreBackup(json: string, storage: BackupStorage, { decide, keepCopy }: RestoreChoices): Promise<RestoreSummary> {
  const replace = new Set<string>()
  for (const conflict of restoreConflicts(json, storage)) if (await decide(conflict)) replace.add(conflict.e3Id)
  if (replace.size) keepCopy(`crisp-signal-keys-before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, exportSecrets(storage))
  return importSecrets(json, storage, replace)
}
