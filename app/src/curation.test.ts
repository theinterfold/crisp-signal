import { describe, expect, it } from 'vitest'
import { curationProblems, parsePollIds, parsePollRef } from './curation'

describe('parsePollIds', () => {
  it('reads a comma-separated list in order, allowing spaces', () => {
    expect(parsePollIds('X', '12, 7,3')).toEqual([12n, 7n, 3n])
  })
  it('treats unset and blank as none', () => {
    expect(parsePollIds('X', undefined)).toEqual([])
    expect(parsePollIds('X', '  ')).toEqual([])
  })
  it('rejects anything but decimal ids, naming the variable', () => {
    expect(() => parsePollIds('VITE_FEATURED_POLLS', '12,abc')).toThrow(/VITE_FEATURED_POLLS.*"abc"/)
    expect(() => parsePollIds('X', '12,,3')).toThrow()
    expect(() => parsePollIds('X', '-1')).toThrow()
  })
  it('reports each bad variable for the build', () => {
    expect(curationProblems({ VITE_FEATURED_POLLS: '1,2', VITE_HIDDEN_POLLS: 'x' })).toEqual([expect.stringMatching(/^VITE_HIDDEN_POLLS/)])
    expect(curationProblems({})).toEqual([])
  })
})

describe('parsePollRef', () => {
  it('reads a number, #number or a poll link', () => {
    expect(parsePollRef('12')).toBe(12n)
    expect(parsePollRef(' #12 ')).toBe(12n)
    expect(parsePollRef('https://poll.theinterfold.com/poll/12')).toBe(12n)
    expect(parsePollRef('poll.theinterfold.com/poll/12/?x=1')).toBe(12n)
  })
  it('refuses anything else', () => {
    expect(parsePollRef('')).toBeUndefined()
    expect(parsePollRef('twelve')).toBeUndefined()
    expect(parsePollRef('https://poll.theinterfold.com/create')).toBeUndefined()
    expect(parsePollRef('https://poll.theinterfold.com/poll/12/extra')).toBeUndefined()
  })
})
