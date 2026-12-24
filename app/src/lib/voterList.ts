import { getAddress, isAddress, type Address } from 'viem'

// Kept free of the app's config: `api/pin.ts` runs this on the server.

/** The most IPFS keeps in one block, so in a CID the app can check (`cid.ts`). */
export const MAX_LIST_BYTES = 256 * 1024
/** 5,000 addresses are 220 kB, and a browser builds their voter tree in about 3 seconds. */
export const MAX_LIST_SIZE = 5_000

/** A full list of these stays below what a tally can hold (17 million, the plaintext modulus) and fits in one IPFS block. */
export const MAX_VOTES_EACH = 3_000

/** Who can vote, and how many votes each address has, in the same order; one each without `votes`. */
export type VoterVotes = { addresses: Address[]; votes?: number[] }

/** The IPFS document of a poll's voters. */
export type VoterListDocument = { schema: 'crisp-signal/voters@1' } & VoterVotes

/** Pasted addresses as the voter tree takes them: checked, without duplicates, ascending. `invalid` holds what is not an address. */
export function parseMembers(text: string): { members: Address[]; invalid: string[] } {
  const entries = text.split(/[\s,;]+/).filter(Boolean)
  const valid = (entry: string) => isAddress(entry) && !/^0x0{40}$/.test(entry)
  const members = [...new Set(entries.filter(valid).map((entry) => getAddress(entry)))].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
  return { members, invalid: entries.filter((entry) => !valid(entry)) }
}

/** Throws unless `value` is a voter list in the one form this app writes, so that a list has one document and one tree. */
export function parseVoterList(value: unknown): VoterListDocument {
  const isList = typeof value === 'object' && value !== null && 'schema' in value && value.schema === 'crisp-signal/voters@1' && 'addresses' in value
  const addresses: unknown = isList ? value.addresses : undefined
  if (!Array.isArray(addresses) || addresses.length === 0 || addresses.length > MAX_LIST_SIZE) throw new Error('This is not a voter list.')
  const { members } = parseMembers(addresses.join(' '))
  if (members.length !== addresses.length || members.some((member, i) => member !== addresses[i])) {
    throw new Error('The voter list has a duplicate, a misplaced entry, or something that is not an address.')
  }
  const votes = 'votes' in (value as object) ? (value as { votes: unknown }).votes : undefined
  if (votes === undefined) return { schema: 'crisp-signal/voters@1', addresses: members }
  const isCount = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_VOTES_EACH
  if (!Array.isArray(votes) || votes.length !== members.length || !votes.every(isCount) || votes.every((n) => n === 1)) {
    throw new Error('The voter list does not give every address its number of votes.')
  }
  return { schema: 'crisp-signal/voters@1', addresses: members, votes }
}
