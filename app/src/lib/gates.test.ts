import { stringToHex, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { loadPassportSdk, loadSdk } from './aztec'
import { describeGate } from './gates'
import { NationalityMode } from './polls'

const ID_GATE = `0x${'11'.repeat(32)}` as Hex
const LIST_GATE = `0x${'22'.repeat(32)}` as Hex
const KNOWN = { idGate: ID_GATE, listGate: LIST_GATE }
const ADULTS = { minAge: 18n, allowMockDocuments: false, nationalityMode: NationalityMode.None, countries: [] }

// Loads the Aztec SDK, which takes longer than vitest's five seconds on a small machine.
describe('what a gate lets in', { timeout: 60_000 }, () => {
  it('reads the ID rules and the voter list a gate announces', async () => {
    const id = await (await loadPassportSdk()).idGate(ID_GATE, ADULTS)
    expect(await describeGate(id, KNOWN)).toEqual({ kind: 'id', gate: id, rules: ADULTS })
    const list = await (await loadSdk()).listGate(LIST_GATE, { root: 7n }, stringToHex('bafylist'))
    expect(await describeGate(list, KNOWN)).toEqual({ kind: 'list', gate: list, list: { censusCid: 'bafylist', censusRoot: 7n } })
  })

  it('never shows ID rules the gate does not check', async () => {
    const { idGate } = await loadPassportSdk()
    const adults = await idGate(ID_GATE, ADULTS)
    const anyone = await idGate(ID_GATE, { ...ADULTS, minAge: 0n })
    expect(await describeGate({ ...anyone, data: adults.data }, KNOWN)).toMatchObject({ kind: 'unknown' })
  })

  it('does not explain a gate at another address, or another function of a known one', async () => {
    const list = await (await loadSdk()).listGate(LIST_GATE, { root: 7n }, stringToHex('bafylist'))
    expect(await describeGate({ ...list, contractAddress: `0x${'33'.repeat(32)}` }, KNOWN)).toMatchObject({ kind: 'unknown' })
    expect(await describeGate({ ...list, selector: list.selector + 1 }, KNOWN)).toMatchObject({ kind: 'unknown' })
  })
})
