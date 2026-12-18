import { describe, expect, it } from 'vitest'
import { ACCOUNT_KEY, exportSecrets, importSecrets, restoreConflicts, slotKeyKey, stagingCounterKey, type BackupStorage } from './backup'

const memory = (): BackupStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>()
  return {
    data,
    get length() {
      return data.size
    },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  }
}

const KEY_A = `0x${'11'.repeat(32)}`
const KEY_B = `0x${'22'.repeat(32)}`
const KEY_C = `0x${'ab'.repeat(32)}`
const field = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
const account = { secret: field(1), salt: field(2), signingKey: field(3) }

describe('backup', () => {
  it('round-trips the slot keys and staging counters into an empty browser, and exports no Aztec account', () => {
    const a = memory()
    // A browser that still holds the old persistent account does not back it up.
    a.setItem(ACCOUNT_KEY, JSON.stringify(account))
    a.setItem(slotKeyKey(7n), KEY_A)
    a.setItem(slotKeyKey(9n), KEY_B)
    a.setItem(stagingCounterKey(7n), '3')
    a.setItem('crisp-signal:ciphertext:v1:7:0xabc', 'ff')
    const json = exportSecrets(a)
    expect(JSON.parse(json).stagingCounters).toEqual({ '7': 3 })
    expect(JSON.parse(json)).not.toHaveProperty('aztecAccount')
    expect(json).not.toContain(account.secret)

    const b = memory()
    expect(importSecrets(json, b)).toEqual({ restored: ['7', '9'], stagingCounters: 1, conflicts: [], replaced: [] })
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
    expect(b.getItem(slotKeyKey(9n))).toBe(KEY_B)
    expect(b.getItem(stagingCounterKey(7n))).toBe('3')
    expect(b.getItem(ACCOUNT_KEY)).toBeNull()
    expect(exportSecrets(b)).toBe(json)
  })

  it('only moves a counter up', () => {
    const a = memory()
    a.setItem(stagingCounterKey(7n), '2')
    const json = exportSecrets(a)
    const b = memory()
    b.setItem(stagingCounterKey(7n), '5')
    expect(importSecrets(json, b).stagingCounters).toBe(0)
    expect(b.getItem(stagingCounterKey(7n))).toBe('5')
    b.setItem(stagingCounterKey(7n), '1')
    expect(importSecrets(json, b).stagingCounters).toBe(1)
    expect(b.getItem(stagingCounterKey(7n))).toBe('2')
  })

  it('keeps what the browser already holds and reports the conflict, counters included', () => {
    const a = memory()
    a.setItem(slotKeyKey(7n), KEY_A)
    a.setItem(stagingCounterKey(7n), '4')
    const b = memory()
    b.setItem(slotKeyKey(7n), KEY_B)
    expect(importSecrets(exportSecrets(a), b)).toEqual({ restored: [], stagingCounters: 0, conflicts: ['7'], replaced: [] })
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_B)
    expect(b.getItem(stagingCounterKey(7n))).toBeNull()
  })

  it('lists the conflicts without writing, and an identical key is no conflict', () => {
    const b = memory()
    b.setItem(slotKeyKey(7n), KEY_B)
    b.setItem(slotKeyKey(8n), KEY_C)
    const file = JSON.stringify({ slotKeys: { '7': KEY_A, '8': `0x${'AB'.repeat(32)}`, '9': KEY_B } })
    expect(restoreConflicts(file, b)).toEqual([{ e3Id: '7', existing: KEY_B, backup: KEY_A }])
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_B)
    expect(importSecrets(file, b)).toEqual({ restored: ['9'], stagingCounters: 0, conflicts: ['7'], replaced: [] })
    expect(() => restoreConflicts('nope', b)).toThrow('not valid JSON')
  })

  it('replaces a conflicting key only for the polls it is told to, with the backup\'s counter', () => {
    const a = memory()
    a.setItem(slotKeyKey(7n), KEY_A)
    a.setItem(stagingCounterKey(7n), '2')
    a.setItem(slotKeyKey(8n), KEY_A)
    a.setItem(stagingCounterKey(8n), '6')
    const b = memory()
    b.setItem(slotKeyKey(7n), KEY_B)
    b.setItem(stagingCounterKey(7n), '9')
    b.setItem(slotKeyKey(8n), KEY_B)
    b.setItem(stagingCounterKey(8n), '9')
    expect(importSecrets(exportSecrets(a), b, new Set(['7']))).toEqual({ restored: [], stagingCounters: 1, conflicts: ['8'], replaced: ['7'] })
    // 7 is the backup's key with the backup's count (not the larger count of the key that is gone); 8 is untouched.
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
    expect(b.getItem(stagingCounterKey(7n))).toBe('2')
    expect(b.getItem(slotKeyKey(8n))).toBe(KEY_B)
    expect(b.getItem(stagingCounterKey(8n))).toBe('9')
    // A poll in `replace` that does not conflict is just restored; a key the file does not have is never touched.
    const c = memory()
    c.setItem(slotKeyKey(5n), KEY_B)
    expect(importSecrets(exportSecrets(a), c, new Set(['7', '5']))).toEqual({ restored: ['7', '8'], stagingCounters: 2, conflicts: [], replaced: [] })
    expect(c.getItem(slotKeyKey(5n))).toBe(KEY_B)
  })

  it('tracks a conflict under the canonical poll id, whatever the file spells', () => {
    const b = memory()
    b.setItem(slotKeyKey(7n), KEY_B)
    const edited = JSON.stringify({ slotKeys: { '07': KEY_A }, stagingCounters: { '7': 4 } })
    expect(importSecrets(edited, b)).toEqual({ restored: [], stagingCounters: 0, conflicts: ['7'], replaced: [] })
    expect(b.getItem(stagingCounterKey(7n))).toBeNull()
  })

  it('rejects a counter that is not a safe integer', () => {
    const b = memory()
    for (const used of [2 ** 53, 1e21]) {
      expect(() => importSecrets(`{"stagingCounters":{"7":${used === 1e21 ? '1e21' : String(used)}}}`, b)).toThrow('malformed')
    }
    expect(b.data.size).toBe(0)
    expect(importSecrets(`{"stagingCounters":{"7":${Number.MAX_SAFE_INTEGER}}}`, b).stagingCounters).toBe(1)
  })

  it('restores a backup made before counters were included', () => {
    const b = memory()
    const old = JSON.stringify({ aztecAccount: account, slotKeys: { '7': KEY_A } })
    expect(importSecrets(old, b)).toEqual({ restored: ['7'], stagingCounters: 0, conflicts: [], replaced: [] })
    // The slot key is restored; the old file's account is accepted and ignored: not stored, not reported, not a conflict.
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
    expect(b.getItem(ACCOUNT_KEY)).toBeNull()
  })

  it('ignores the account of an old file even when the browser holds another or the file\'s is malformed', () => {
    const b = memory()
    b.setItem(ACCOUNT_KEY, JSON.stringify({ ...account, secret: field(9) }))
    expect(importSecrets(JSON.stringify({ aztecAccount: account, slotKeys: { '7': KEY_A } }), b).conflicts).toEqual([])
    expect(importSecrets(JSON.stringify({ aztecAccount: { secret: 'not hex' }, slotKeys: { '9': KEY_B } }), b)).toEqual({ restored: ['9'], stagingCounters: 0, conflicts: [], replaced: [] })
    // What the browser held is untouched.
    expect(JSON.parse(b.getItem(ACCOUNT_KEY)!).secret).toBe(field(9))
  })

  it('treats an unusable stored key as no key, so a restore can fix it', () => {
    const b = memory()
    b.setItem(slotKeyKey(7n), 'garbage')
    expect(restoreConflicts(JSON.stringify({ slotKeys: { '7': KEY_A } }), b)).toEqual([])
    expect(importSecrets(JSON.stringify({ slotKeys: { '7': KEY_A } }), b).restored).toEqual(['7'])
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
  })

  it('rejects a malformed file without changing anything', () => {
    const b = memory()
    expect(() => importSecrets('nope', b)).toThrow('not valid JSON')
    expect(() => importSecrets(JSON.stringify({ slotKeys: { '7': KEY_A }, stagingCounters: { '7': -1 } }), b)).toThrow('malformed')
    expect(() => importSecrets(JSON.stringify({ slotKeys: { '7': '0x12' } }), b)).toThrow('malformed')
    // Well-formed hex that no key or field element can be: zero, the curve order, past a field modulus, not hex at all.
    const zero = `0x${'00'.repeat(32)}`
    const order = '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
    expect(() => importSecrets(JSON.stringify({ slotKeys: { '7': zero } }), b)).toThrow('malformed')
    expect(() => importSecrets(JSON.stringify({ slotKeys: { '7': order } }), b)).toThrow('malformed')
    expect(b.data.size).toBe(0)
  })
})
