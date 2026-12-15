import { describe, expect, it } from 'vitest'
import { ACCOUNT_KEY, exportSecrets, importSecrets, slotKeyKey, stagingCounterKey, type BackupStorage } from './backup'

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
  }
}

const KEY_A = `0x${'11'.repeat(32)}`
const KEY_B = `0x${'22'.repeat(32)}`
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
    expect(importSecrets(json, b)).toEqual({ slotKeys: 2, stagingCounters: 1, conflicts: [] })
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
    expect(importSecrets(exportSecrets(a), b)).toEqual({ slotKeys: 0, stagingCounters: 0, conflicts: ['the slot key of poll 7'] })
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_B)
    expect(b.getItem(stagingCounterKey(7n))).toBeNull()
  })

  it('tracks a conflict under the canonical poll id, whatever the file spells', () => {
    const b = memory()
    b.setItem(slotKeyKey(7n), KEY_B)
    const edited = JSON.stringify({ slotKeys: { '07': KEY_A }, stagingCounters: { '7': 4 } })
    expect(importSecrets(edited, b)).toEqual({ slotKeys: 0, stagingCounters: 0, conflicts: ['the slot key of poll 7'] })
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
    expect(importSecrets(old, b)).toEqual({ slotKeys: 1, stagingCounters: 0, conflicts: [] })
    // The slot key is restored; the old file's account is accepted and ignored: not stored, not reported, not a conflict.
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
    expect(b.getItem(ACCOUNT_KEY)).toBeNull()
  })

  it('ignores the account of an old file even when the browser holds another or the file\'s is malformed', () => {
    const b = memory()
    b.setItem(ACCOUNT_KEY, JSON.stringify({ ...account, secret: field(9) }))
    expect(importSecrets(JSON.stringify({ aztecAccount: account, slotKeys: { '7': KEY_A } }), b).conflicts).toEqual([])
    expect(importSecrets(JSON.stringify({ aztecAccount: { secret: 'not hex' }, slotKeys: { '9': KEY_B } }), b)).toEqual({ slotKeys: 1, stagingCounters: 0, conflicts: [] })
    // What the browser held is untouched.
    expect(JSON.parse(b.getItem(ACCOUNT_KEY)!).secret).toBe(field(9))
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
