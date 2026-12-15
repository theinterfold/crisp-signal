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
const account = { secret: '0x01', salt: '0x02', signingKey: '0x03' }

describe('backup', () => {
  it('round-trips the account, slot keys and staging counters into an empty browser', () => {
    const a = memory()
    a.setItem(ACCOUNT_KEY, JSON.stringify(account))
    a.setItem(slotKeyKey(7n), KEY_A)
    a.setItem(slotKeyKey(9n), KEY_B)
    a.setItem(stagingCounterKey(7n), '3')
    a.setItem('crisp-signal:ciphertext:v1:7:0xabc', 'ff')
    const json = exportSecrets(a)
    expect(JSON.parse(json).stagingCounters).toEqual({ '7': 3 })

    const b = memory()
    expect(importSecrets(json, b)).toEqual({ account: true, slotKeys: 2, stagingCounters: 1, conflicts: [] })
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
    expect(b.getItem(slotKeyKey(9n))).toBe(KEY_B)
    expect(b.getItem(stagingCounterKey(7n))).toBe('3')
    expect(JSON.parse(b.getItem(ACCOUNT_KEY)!)).toEqual(account)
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
    expect(importSecrets(exportSecrets(a), b)).toEqual({ account: false, slotKeys: 0, stagingCounters: 0, conflicts: ['the slot key of poll 7'] })
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_B)
    expect(b.getItem(stagingCounterKey(7n))).toBeNull()
  })

  it('restores a backup made before counters were included', () => {
    const b = memory()
    const old = JSON.stringify({ aztecAccount: account, slotKeys: { '7': KEY_A } })
    expect(importSecrets(old, b)).toEqual({ account: true, slotKeys: 1, stagingCounters: 0, conflicts: [] })
  })

  it('rejects a malformed file without changing anything', () => {
    const b = memory()
    expect(() => importSecrets('nope', b)).toThrow('not valid JSON')
    expect(() => importSecrets(JSON.stringify({ slotKeys: { '7': KEY_A }, stagingCounters: { '7': -1 } }), b)).toThrow('malformed')
    expect(() => importSecrets(JSON.stringify({ slotKeys: { '7': '0x12' } }), b)).toThrow('malformed')
    expect(b.data.size).toBe(0)
  })
})
