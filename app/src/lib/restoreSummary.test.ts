import { describe, expect, it } from 'vitest'
import type { RestoreSummary } from './backup'
import { describeRestore, pollName, pollNumbers } from './restoreSummary'

// Real E3 ids are 77 digits: nothing of one may reach the voter.
const E0 = '38930326319305342630498894574530831019585153972814617856064346383125355429918'
const E1 = '38930326319305342630498894574530831019585153972814617856064346383125355429927'
const E2 = '38930326319305342630498894574530831019585153972814617856064346383125355429926'
const OTHER = '11111111111111111111111111111111111111111111111111111111111111111111111111111'
const numbers = pollNumbers([{ id: 0n, e3Id: BigInt(E0) }, { id: 1n, e3Id: BigInt(E1) }, { id: 2n, e3Id: BigInt(E2) }], true)
const summary = (over: Partial<RestoreSummary>): RestoreSummary => ({ restored: [], stagingCounters: 0, conflicts: [], replaced: [], keptCopies: 0, ...over })

describe('describeRestore', () => {
  it('names polls by board number and shows no E3 id', () => {
    const all = new Map([[E0, true], [E1, true]])
    const notice = describeRestore(summary({ restored: [E1, E0, OTHER], stagingCounters: 3 }), all, numbers)
    expect(notice).toEqual({ tone: 'success', text: 'Restored #0 and #1 — both registered. 1 key from another board.' })
    expect(JSON.stringify(notice)).not.toMatch(/\d{20}/)
  })

  it('warns when a restored key is not registered or could not be checked', () => {
    const notice = describeRestore(summary({ restored: [E0, E1, E2] }), new Map([[E0, true], [E1, false]]), numbers)
    expect(notice).toEqual({ tone: 'warning', text: 'Restored #0, #1 and #2 — #0 registered; #1 not registered yet; #2 could not be checked.' })
    expect(describeRestore(summary({ replaced: [E2] }), new Map([[E2, true]]), numbers).text).toBe('Restored #2 — registered.')
  })

  it('reports kept keys with numbers, and other boards by count only', () => {
    const notice = describeRestore(summary({ conflicts: [E1, OTHER, E0] }), new Map(), numbers)
    expect(notice).toEqual({ tone: 'warning', text: "Kept this browser's key for #0, #1 and 1 from another board." })
  })

  it('says when there is nothing to restore', () => {
    expect(describeRestore(summary({}), new Map(), numbers)).toMatchObject({ tone: 'info', text: expect.stringContaining('Nothing to restore') })
  })

  it('does not claim another board when the list of polls was not read', () => {
    const partial = pollNumbers([{ id: 1n, e3Id: BigInt(E1) }], false)
    expect(describeRestore(summary({ restored: [E1, E0] }), new Map([[E1, true]]), partial).text).toBe('Restored #1 — registered. 1 key from a poll that is not listed.')
  })
})

describe('pollName', () => {
  it('uses #N in the dialogs, and never the E3 id', () => {
    expect(pollName(E1, numbers)).toBe('poll #1')
    expect(pollName(OTHER, numbers)).toBe('a poll from another board')
  })
})
