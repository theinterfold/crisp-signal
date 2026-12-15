import type { Hex } from 'viem'

/**
 * What this browser keeps for a voter and cannot rebuild: the Aztec account, the slot key of each poll, and how many staging passes
 * each slot key has used in each poll (one counter per poll, because each poll has one slot key). The server accepts a pass counter
 * once, so a restore that forgot the counters would stage with spent ones and be refused (`The staging pass was already used`) until it
 * had walked past all of them.
 */
export const ACCOUNT_KEY = 'crisp-signal:aztec-account:v1'
export const SLOT_KEY_PREFIX = 'crisp-signal:slot-key:v1:'
export const STAGING_COUNTER_PREFIX = 'crisp-signal:staging-counter:v1:'
export const slotKeyKey = (e3Id: bigint) => `${SLOT_KEY_PREFIX}${e3Id}`
export const stagingCounterKey = (e3Id: bigint) => `${STAGING_COUNTER_PREFIX}${e3Id}`

/** The part of `Storage` the backup needs, so it can be tested without a browser. */
export type BackupStorage = Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>

const HEX_32 = /^0x[0-9a-fA-F]{64}$/
// What the keys must be, so a file that passes is one the app can use: viem refuses an out-of-range private key when the page renders, and
// `Fr`/`Fq.fromHexString` throw when the Aztec session starts, and neither is repaired by reloading.
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
/** BN254's scalar field: Aztec's `Fr`. */
const FR_MODULUS = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
/** BN254's base field, Grumpkin's scalar field: Aztec's `Fq`. */
const FQ_MODULUS = 21888242871839275222246405745257275088696311157297823662689037894645226208583n
const isHexBelow = (value: unknown, bound: bigint, nonZero = false): boolean =>
  typeof value === 'string' && HEX_32.test(value) && BigInt(value) < bound && (!nonZero || BigInt(value) !== 0n)
const POLL_ID = /^\d+$/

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
  return JSON.stringify({ aztecAccount: JSON.parse(storage.getItem(ACCOUNT_KEY) ?? 'null'), slotKeys, stagingCounters }, null, 2)
}

export type RestoreSummary = { account: boolean; slotKeys: number; stagingCounters: number; conflicts: string[] }

/**
 * Restores a backup made by {@link exportSecrets} into a browser. It never replaces what the browser already holds: a different
 * account or slot key is reported in `conflicts` and kept, because overwriting it could orphan a registration. A staging counter only
 * ever moves up (the larger of the two wins), so restoring an old backup cannot make the browser reuse a pass. Backups made before
 * counters were included restore the same way, without them.
 */
export function importSecrets(json: string, storage: BackupStorage = localStorage): RestoreSummary {
  let backup: { aztecAccount?: unknown; slotKeys?: unknown; stagingCounters?: unknown }
  try {
    backup = JSON.parse(json)
  } catch {
    throw new Error('This is not a backup file: it is not valid JSON.')
  }
  if (typeof backup !== 'object' || backup === null || Array.isArray(backup)) throw new Error('This is not a backup file.')

  const summary: RestoreSummary = { account: false, slotKeys: 0, stagingCounters: 0, conflicts: [] }
  const records = (value: unknown, what: string): [string, unknown][] => {
    if (value === undefined || value === null) return []
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`The backup's ${what} are malformed.`)
    return Object.entries(value)
  }
  // Check everything before writing anything, so a bad file changes nothing.
  const slotKeys = records(backup.slotKeys, 'slot keys').map(([id, key]) => {
    if (!POLL_ID.test(id) || !isHexBelow(key, SECP256K1_ORDER, true)) throw new Error(`The backup's slot key for poll ${id} is malformed.`)
    return [BigInt(id).toString(), key as Hex] as const
  })
  const counters = records(backup.stagingCounters, 'staging counters').map(([id, used]) => {
    if (!POLL_ID.test(id) || typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) {
      throw new Error(`The backup's staging counter for poll ${id} is malformed.`)
    }
    return [BigInt(id).toString(), used] as const
  })
  const account = backup.aztecAccount
  if (account !== undefined && account !== null) {
    const stored = account as { secret?: unknown; salt?: unknown; signingKey?: unknown }
    if (typeof account !== 'object' || !isHexBelow(stored.secret, FR_MODULUS) || !isHexBelow(stored.salt, FR_MODULUS) || !isHexBelow(stored.signingKey, FQ_MODULUS, true)) {
      throw new Error("The backup's Aztec account is malformed.")
    }
  }

  if (account !== undefined && account !== null) {
    const existing = storage.getItem(ACCOUNT_KEY)
    if (existing === null) {
      storage.setItem(ACCOUNT_KEY, JSON.stringify(account))
      summary.account = true
    } else if (JSON.stringify(JSON.parse(existing)) !== JSON.stringify(account)) {
      summary.conflicts.push('the Aztec account')
    }
  }
  const conflicting = new Set<string>()
  for (const [id, key] of slotKeys) {
    const existing = storage.getItem(slotKeyKey(BigInt(id)))
    if (existing === null) {
      storage.setItem(slotKeyKey(BigInt(id)), key)
      summary.slotKeys++
    } else if (existing.toLowerCase() !== key.toLowerCase()) {
      summary.conflicts.push(`the slot key of poll ${id}`)
      conflicting.add(id)
    }
  }
  for (const [id, used] of counters) {
    // The counters count the passes of the backup's slot key; the browser keeps another.
    if (conflicting.has(id)) continue
    const current = Number(storage.getItem(stagingCounterKey(BigInt(id))) ?? 0)
    if (Number.isInteger(current) && current >= used) continue
    storage.setItem(stagingCounterKey(BigInt(id)), String(used))
    summary.stagingCounters++
  }
  return summary
}
