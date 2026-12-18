import { describe, expect, it, vi } from 'vitest'
import { ACCOUNT_KEY, REPLACED_COUNTER_PREFIX, REPLACED_SLOT_KEY_PREFIX, exportSecrets, importSecrets, restoreBackup, restoreConflicts, slotKeyKey, stagingCounterKey, type BackupStorage } from './backup'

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
    expect(importSecrets(json, b)).toEqual({ restored: ['7', '9'], stagingCounters: 1, conflicts: [], replaced: [], keptCopies: 0 })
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
    expect(importSecrets(exportSecrets(a), b)).toEqual({ restored: [], stagingCounters: 0, conflicts: ['7'], replaced: [], keptCopies: 0 })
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
    expect(importSecrets(file, b)).toEqual({ restored: ['9'], stagingCounters: 0, conflicts: ['7'], replaced: [], keptCopies: 0 })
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
    expect(importSecrets(exportSecrets(a), b, new Set(['7']))).toEqual({ restored: [], stagingCounters: 1, conflicts: ['8'], replaced: ['7'], keptCopies: 0 })
    // 7 is the backup's key with the backup's count (not the larger count of the key that is gone); 8 is untouched.
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
    expect(b.getItem(stagingCounterKey(7n))).toBe('2')
    expect(b.getItem(slotKeyKey(8n))).toBe(KEY_B)
    expect(b.getItem(stagingCounterKey(8n))).toBe('9')
    // A poll in `replace` that does not conflict is just restored; a key the file does not have is never touched.
    const c = memory()
    c.setItem(slotKeyKey(5n), KEY_B)
    expect(importSecrets(exportSecrets(a), c, new Set(['7', '5']))).toEqual({ restored: ['7', '8'], stagingCounters: 2, conflicts: [], replaced: [], keptCopies: 0 })
    expect(c.getItem(slotKeyKey(5n))).toBe(KEY_B)
  })

  it('refuses poll ids that are not canonical, so no poll can appear twice', () => {
    const b = memory()
    for (const id of ['07', '00', '7 ', '+7', '1e3']) {
      expect(() => importSecrets(JSON.stringify({ slotKeys: { [id]: KEY_A } }), b)).toThrow('malformed')
      expect(() => importSecrets(JSON.stringify({ stagingCounters: { [id]: 1 } }), b)).toThrow('malformed')
    }
    // "7" and "07" in one file: refused whole, nothing written.
    expect(() => importSecrets(`{"slotKeys":{"7":"${KEY_A}","07":"${KEY_B}"}}`, b)).toThrow('malformed')
    expect(b.data.size).toBe(0)
    expect(importSecrets(JSON.stringify({ slotKeys: { '0': KEY_A, '10': KEY_B } }), b).restored).toEqual(['0', '10'])
  })

  describe('replaced keys', () => {
    const swap = () => {
      const a = memory()
      a.setItem(slotKeyKey(7n), KEY_A)
      const b = memory()
      b.setItem(slotKeyKey(7n), KEY_B)
      b.setItem(stagingCounterKey(7n), '4')
      return { file: exportSecrets(a), b }
    }
    const replacedNames = (b: ReturnType<typeof memory>, prefix: string) => [...b.data.keys()].filter((k) => k.startsWith(prefix))

    it('keeps the replaced key and its counter in the browser before replacing', () => {
      const { file, b } = swap()
      importSecrets(file, b, new Set(['7']))
      expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
      const [name] = replacedNames(b, REPLACED_SLOT_KEY_PREFIX)
      expect(name).toMatch(/^crisp-signal:slot-key-replaced:v1:7:\d+$/)
      expect(b.getItem(name)).toBe(KEY_B)
      expect(b.getItem(name.replace(REPLACED_SLOT_KEY_PREFIX, REPLACED_COUNTER_PREFIX))).toBe('4')
      // Declining keeps nothing.
      const declined = swap()
      importSecrets(declined.file, declined.b)
      expect(replacedNames(declined.b, REPLACED_SLOT_KEY_PREFIX)).toEqual([])
    })

    it('exports the replaced keys, and a restore brings them back as copies, never as the active key', () => {
      const { file, b } = swap()
      importSecrets(file, b, new Set(['7']))
      const exported = JSON.parse(exportSecrets(b))
      expect(exported.slotKeys).toEqual({ '7': KEY_A })
      expect(exported.replacedSlotKeys['7']).toEqual([{ replacedAt: expect.any(Number), key: KEY_B, stagingCounter: 4 }])
      // A new browser that holds another key for the poll, and one that holds none.
      const c = memory()
      expect(importSecrets(JSON.stringify(exported), c)).toMatchObject({ restored: ['7'], keptCopies: 1 })
      expect(c.getItem(slotKeyKey(7n))).toBe(KEY_A)
      expect(JSON.parse(exportSecrets(c)).replacedSlotKeys).toEqual(exported.replacedSlotKeys)
      // Only a copy comes back when the file has no active key of that poll: the copy is not installed.
      const onlyCopy = memory()
      expect(importSecrets(JSON.stringify({ replacedSlotKeys: exported.replacedSlotKeys }), onlyCopy)).toMatchObject({ restored: [], keptCopies: 1 })
      expect(onlyCopy.getItem(slotKeyKey(7n))).toBeNull()
      // Restoring the same file again adds nothing.
      expect(importSecrets(JSON.stringify(exported), c)).toMatchObject({ restored: [], keptCopies: 0 })
      expect(replacedNames(c, REPLACED_SLOT_KEY_PREFIX)).toHaveLength(1)
    })

    it('does not copy a replaced key the browser holds as its active key, and refuses malformed entries', () => {
      const b = memory()
      b.setItem(slotKeyKey(7n), KEY_B)
      expect(importSecrets(JSON.stringify({ replacedSlotKeys: { '7': [{ key: KEY_B, replacedAt: 1 }] } }), b).keptCopies).toBe(0)
      for (const bad of [{ key: '0x12', replacedAt: 1 }, { key: KEY_A, replacedAt: -1 }, { key: KEY_A, replacedAt: 1, stagingCounter: 'x' }, null]) {
        expect(() => importSecrets(JSON.stringify({ replacedSlotKeys: { '7': [bad] } }), b)).toThrow('malformed')
      }
      expect(() => importSecrets(JSON.stringify({ replacedSlotKeys: { '07': [] } }), b)).toThrow('malformed')
      expect(() => importSecrets(JSON.stringify({ replacedSlotKeys: { '7': {} } }), b)).toThrow('malformed')
      expect(replacedNames(b, REPLACED_SLOT_KEY_PREFIX)).toEqual([])
    })

    it('keeps two replaced keys of one poll apart even within a millisecond', () => {
      const b = memory()
      b.setItem(slotKeyKey(7n), KEY_B)
      const first = JSON.stringify({ slotKeys: { '7': KEY_A } })
      const second = JSON.stringify({ slotKeys: { '7': KEY_C } })
      vi.useFakeTimers()
      try {
        importSecrets(first, b, new Set(['7']))
        importSecrets(second, b, new Set(['7']))
      } finally {
        vi.useRealTimers()
      }
      expect(JSON.parse(exportSecrets(b)).replacedSlotKeys['7'].map((e: { key: string }) => e.key)).toEqual([KEY_B, KEY_A])
    })
  })

  describe('restoreBackup', () => {
    const holder = () => {
      const b = memory()
      b.setItem(slotKeyKey(7n), KEY_B)
      b.setItem(stagingCounterKey(7n), '2')
      return b
    }
    const file = JSON.stringify({ slotKeys: { '7': KEY_A, '8': KEY_A } })

    it('saves what the browser holds before it replaces a key, in the export format', async () => {
      const b = holder()
      const before = exportSecrets(b)
      const copies: [string, string][] = []
      const order: string[] = []
      const summary = await restoreBackup(file, b, {
        decide: async () => true,
        keepCopy: (name, json) => {
          order.push(`copy while holding ${b.getItem(slotKeyKey(7n))}`)
          copies.push([name, json])
        },
      })
      expect(summary).toMatchObject({ replaced: ['7'], restored: ['8'] })
      expect(copies).toHaveLength(1)
      expect(copies[0][0]).toMatch(/^crisp-signal-keys-before-restore-.+\.json$/)
      expect(copies[0][1]).toBe(before)
      expect(order).toEqual([`copy while holding ${KEY_B}`])
      expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
    })

    it('saves nothing when no key is replaced', async () => {
      const keepCopy = (): void => {
        throw new Error('no copy expected')
      }
      const b = holder()
      expect(await restoreBackup(file, b, { decide: async () => false, keepCopy })).toMatchObject({ conflicts: ['7'], replaced: [], restored: ['8'] })
      expect(b.getItem(slotKeyKey(7n))).toBe(KEY_B)
      expect(await restoreBackup(file, memory(), { decide: async () => true, keepCopy })).toMatchObject({ restored: ['7', '8'] })
    })

    it('asks nothing and writes nothing for a bad file', async () => {
      const b = holder()
      const never = async (): Promise<boolean> => {
        throw new Error('not asked')
      }
      await expect(restoreBackup('{"slotKeys":{"07":"x"}}', b, { decide: never, keepCopy: never as never })).rejects.toThrow('malformed')
    })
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
    expect(importSecrets(old, b)).toEqual({ restored: ['7'], stagingCounters: 0, conflicts: [], replaced: [], keptCopies: 0 })
    // The slot key is restored; the old file's account is accepted and ignored: not stored, not reported, not a conflict.
    expect(b.getItem(slotKeyKey(7n))).toBe(KEY_A)
    expect(b.getItem(ACCOUNT_KEY)).toBeNull()
  })

  it('ignores the account of an old file even when the browser holds another or the file\'s is malformed', () => {
    const b = memory()
    b.setItem(ACCOUNT_KEY, JSON.stringify({ ...account, secret: field(9) }))
    expect(importSecrets(JSON.stringify({ aztecAccount: account, slotKeys: { '7': KEY_A } }), b).conflicts).toEqual([])
    expect(importSecrets(JSON.stringify({ aztecAccount: { secret: 'not hex' }, slotKeys: { '9': KEY_B } }), b)).toEqual({ restored: ['9'], stagingCounters: 0, conflicts: [], replaced: [], keptCopies: 0 })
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
