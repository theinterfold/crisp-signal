import { describe, expect, it } from 'vitest'
import { curationProblems, parsePollIds, parsePollRef as parse } from './curation'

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
  const HERE = 'poll.theinterfold.com'
  const SIBLING = 'poll-testnet.theinterfold.com'
  const parsePollRef = (input: string, host: string, hasMembers = false) => parse(input, host, SIBLING, hasMembers)
  it('reads a number, #number or a link to this site as a poll here', () => {
    expect(parsePollRef('12', HERE)).toEqual({ id: 12n })
    expect(parsePollRef(' #12 ', HERE)).toEqual({ id: 12n })
    expect(parsePollRef('https://poll.theinterfold.com/poll/12', HERE)).toEqual({ id: 12n })
    expect(parsePollRef('poll.theinterfold.com/poll/12/?x=1', HERE)).toEqual({ id: 12n })
  })
  it('keeps a link to another site, which names another board', () => {
    expect(parsePollRef('https://poll-testnet.theinterfold.com/poll/12', HERE)).toEqual({ url: 'https://poll-testnet.theinterfold.com/poll/12' })
    expect(parsePollRef('poll-testnet.theinterfold.com/poll/12', HERE)).toEqual({ url: 'https://poll-testnet.theinterfold.com/poll/12' })
  })
  it('refuses anything else', () => {
    expect(parsePollRef('', HERE)).toBeUndefined()
    expect(parsePollRef('twelve', HERE)).toBeUndefined()
    expect(parsePollRef('https://poll.theinterfold.com/create', HERE)).toBeUndefined()
    expect(parsePollRef('https://poll.theinterfold.com/poll/12/extra', HERE)).toBeUndefined()
    expect(parsePollRef('javascript:alert(1)//poll/12', HERE)).toBeUndefined()
  })
  it('tells a voter-list poll from the poll with the same number', () => {
    expect(parsePollRef('https://poll.theinterfold.com/members/12', HERE, true)).toEqual({ id: 12n, members: true })
    expect(parsePollRef('https://evil.example/members/12', HERE, true)).toBeUndefined()
  })
  it('opens a voter-list poll only on the site that has such polls', () => {
    expect(parsePollRef('https://poll.theinterfold.com/members/12', HERE)).toBeUndefined()
    expect(parsePollRef('https://poll-testnet.theinterfold.com/members/12', HERE)).toEqual({ url: 'https://poll-testnet.theinterfold.com/members/12' })
    expect(parsePollRef('https://poll-testnet.theinterfold.com/members/12', HERE, true)).toBeUndefined()
  })
  it('refuses links to any other host, and plain http to the sibling', () => {
    expect(parsePollRef('https://evil.example/poll/1', HERE)).toBeUndefined()
    expect(parsePollRef('evil.example/poll/1', HERE)).toBeUndefined()
    expect(parsePollRef('http://poll-testnet.theinterfold.com/poll/1', HERE)).toBeUndefined()
  })
})
