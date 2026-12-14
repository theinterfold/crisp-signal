import { describe, expect, it } from 'vitest'
import { NationalityMode, rulesOfAztecRound, type PollRules } from './polls'

const announced: PollRules = { minAge: 18, allowMockDocuments: false, nationalityMode: NationalityMode.In, countries: ['DEU', 'FRA'], nationalityCommitment: 77n }
const round = { minAge: 18n, allowMockDocuments: false, nationalityMode: 1, nationalityCommitment: 77n }

describe('rulesOfAztecRound', () => {
  it('returns the rules of the round, keeping the announced country list', () => {
    expect(rulesOfAztecRound(announced, round)).toEqual(announced)
  })
  it.each([
    ['age', { minAge: 21n }],
    ['mock documents', { allowMockDocuments: true }],
    ['nationality mode', { nationalityMode: 2 }],
    ['commitment', { nationalityCommitment: 78n }],
  ])('refuses a round whose %s differs from the announcement', (_, change) => {
    expect(() => rulesOfAztecRound(announced, { ...round, ...change })).toThrow(/differ from the ones announced on Ethereum/)
  })
})
