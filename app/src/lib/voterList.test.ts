import { describe, expect, it } from 'vitest'
import { MAX_LIST_BYTES, MAX_LIST_SIZE, MAX_VOTES_EACH, parseMembers, parseVoterList } from './voterList'

const A = '0x00000000000000000000000000000000000000AA'
const B = '0x00000000000000000000000000000000000000bb'

describe('a pasted voter list', () => {
  it('is what the voter tree takes: ascending, one entry per address whatever its case', () => {
    expect(parseMembers(`${B}, ${A}\n${A.toLowerCase()};  ${B}`).members.map((m) => m.toLowerCase())).toEqual([A.toLowerCase(), B])
  })

  it('names what is not an address instead of dropping it, the zero address included', () => {
    const zero = `0x${'0'.repeat(40)}`
    expect(parseMembers(`${A} vitalik.eth ${zero} 0x12`).invalid).toEqual(['vitalik.eth', zero, '0x12'])
    // A typo in a checksummed address breaks its checksum.
    expect(parseMembers('0xc7a81aa62520BeabA81D9eB46E4152A4B040120F').invalid).toHaveLength(1)
    expect(parseMembers(' \n').members).toEqual([])
  })
})

describe('a voter-list document', () => {
  const { members } = parseMembers(`${A} ${B}`)
  const list = (addresses: unknown) => ({ schema: 'crisp-signal/voters@1', addresses })

  it('is read in the one form the app writes', () => {
    expect(parseVoterList(list(members))).toEqual(list(members))
    for (const addresses of [[members[1], members[0]], [members[0], members[0]], [members[0], 'nope'], [members.join(' ')], [], 'x', undefined]) {
      expect(() => parseVoterList(list(addresses))).toThrow()
    }
    expect(() => parseVoterList({ addresses: members })).toThrow()
  })

  it('may give every address its votes, in one form too', () => {
    const weighted = { ...list(members), votes: [3, 1] }
    expect(parseVoterList(weighted)).toEqual(weighted)
    for (const votes of [[1, 1], [3], [3, 0], [3, 1.5], [3, '1'], [3, -1], [3, MAX_VOTES_EACH + 1], 'x', null]) expect(() => parseVoterList({ ...list(members), votes })).toThrow()
  })

  it('fits in one IPFS block at the largest size the app allows', () => {
    const { members: most } = parseMembers(Array.from({ length: MAX_LIST_SIZE }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`).join(' '))
    expect(JSON.stringify(parseVoterList({ ...list(most), votes: most.map(() => MAX_VOTES_EACH) })).length).toBeLessThan(MAX_LIST_BYTES)
    expect(() => parseVoterList(list([...most, `0x${'f'.repeat(40)}`]))).toThrow()
  })
})
