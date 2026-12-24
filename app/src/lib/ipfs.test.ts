import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Address } from 'viem'
import { assertBytesMatchCid, isVerifiableCid, rawCid } from './cid'
import { canonicalMetadataJson, labelsProblemOf, type PollMetadata } from './metadata'

// The first import of `./ipfs` pulls in the config and can take seconds on a busy machine; a timeout mid-test would leak its stubs into the next.
vi.setConfig({ testTimeout: 60_000 })

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

const doc = (options: string[]): PollMetadata => ({ schema: 'crisp-signal/poll@1', title: 'Adopt the treaty?', description: '', organisation: 'Council', options })
const bytesOf = (metadata: PollMetadata) => new TextEncoder().encode(canonicalMetadataJson(metadata))

// A real poll of the Sepolia board, pinned through Pinata: its CID is the sha2-256 of exactly these bytes.
const REAL = '{"schema":"crisp-signal/poll@1","title":"What is the best transportation method?","description":"What do you think it\'s the best?","organisation":"World","options":["Car","Plane","Train","Bike","Walk"]}'
const REAL_CID = 'bafkreibszmhqwrtbrsict43kypuqqdjbgkhz55s2yehkg6ptkv6fity2m4'

describe('CIDs the app can verify', () => {
  it('computes the CID Pinata gave a real poll document', async () => {
    expect(await rawCid(new TextEncoder().encode(REAL))).toBe(REAL_CID)
    await assertBytesMatchCid(REAL_CID, new TextEncoder().encode(REAL))
  })

  it('refuses other bytes, and a CID of a form it cannot check', async () => {
    await expect(assertBytesMatchCid(REAL_CID, new TextEncoder().encode(REAL.replace('Car', 'Cab')))).rejects.toThrow(/does not match the poll's CID/)
    // CIDv0 and dag-pb CIDv1: the hash covers a protobuf wrapper, not the bytes, so they are not taken on trust.
    expect(isVerifiableCid('QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG')).toBe(false)
    expect(isVerifiableCid('bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi')).toBe(false)
    await expect(assertBytesMatchCid('bafkreismoketestplaceholder', new Uint8Array([1]))).rejects.toThrow(/cannot be checked/)
  })
})

describe('poll metadata from the gateway', () => {
  it('shows a document whose bytes are the CID\'s and refuses a gateway that swaps the option labels', async () => {
    const real = doc(['Yes', 'No'])
    const cid = await rawCid(bytesOf(real))
    const { fetchMetadata } = await import('./ipfs')

    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytesOf(real))))
    await expect(fetchMetadata(cid)).resolves.toEqual(real)

    vi.resetModules()
    const { fetchMetadata: fresh } = await import('./ipfs')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytesOf(doc(['No', 'Yes'])))))
    await expect(fresh(cid)).rejects.toThrow(/does not match the poll's CID/)
  })
})

describe('uploading poll details', () => {
  const pin = (cid: string) => vi.fn(async () => new Response(JSON.stringify({ cid }), { status: 200 }))

  it('returns the CID of the document sent', async () => {
    const metadata = doc(['Yes', 'No'])
    const cid = await rawCid(bytesOf(metadata))
    vi.stubGlobal('fetch', pin(cid))
    const { uploadMetadata } = await import('./ipfs')
    await expect(uploadMetadata(metadata)).resolves.toBe(cid)
  })

  it('refuses a CID for other content, before the creator pays', async () => {
    const other = await rawCid(bytesOf(doc(['No', 'Yes'])))
    const fetchMock = vi.fn(async (url: string) => (String(url).endsWith('/api/pin') ? new Response(JSON.stringify({ cid: other })) : new Response(bytesOf(doc(['No', 'Yes'])))))
    vi.stubGlobal('fetch', fetchMock)
    const { uploadMetadata } = await import('./ipfs')
    await expect(uploadMetadata(doc(['Yes', 'No']))).rejects.toThrow(/names a different document/)
  })

  it('accepts a CID of another serialisation of the same document, once its content is verified', async () => {
    const metadata = doc(['Yes', 'No'])
    const pretty = new TextEncoder().encode(JSON.stringify(metadata, null, 2))
    const cid = await rawCid(pretty)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).endsWith('/api/pin') ? new Response(JSON.stringify({ cid })) : new Response(pretty))))
    const { uploadMetadata } = await import('./ipfs')
    await expect(uploadMetadata(metadata)).resolves.toBe(cid)
  })

  it('refuses a CID it cannot check at all', async () => {
    vi.stubGlobal('fetch', pin('QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'))
    const { uploadMetadata } = await import('./ipfs')
    await expect(uploadMetadata(doc(['Yes', 'No']))).rejects.toThrow(/could not be checked/)
  })
})

describe('publishing a voter list', () => {
  const members: Address[] = ['0x0000000000000000000000000000000000000001', '0x0000000000000000000000000000000000000002']
  const bytes = (addresses: Address[]) => new TextEncoder().encode(JSON.stringify({ schema: 'crisp-signal/voters@1', addresses }))
  const serve = (cid: string, content: Response) =>
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).startsWith('/api/pin') ? new Response(JSON.stringify({ cid })) : content)))

  it('returns the CID once the list can be read back', async () => {
    const cid = await rawCid(bytes(members))
    serve(cid, new Response(bytes(members)))
    const { uploadVoterList } = await import('./ipfs')
    await expect(uploadVoterList({ addresses: members })).resolves.toBe(cid)
  })

  it('refuses a list nobody can read, or another one, before the creator pays', async () => {
    serve(await rawCid(bytes(members)), new Response('', { status: 504 }))
    const { uploadVoterList } = await import('./ipfs')
    await expect(uploadVoterList({ addresses: members })).rejects.toThrow(/could not be read back/)
    const other = members.slice(0, 1)
    serve(await rawCid(bytes(other)), new Response(bytes(other)))
    await expect(uploadVoterList({ addresses: members })).rejects.toThrow(/names a different list/)
    serve(await rawCid(bytes(members)), new Response(bytes(members)))
    await expect(uploadVoterList({ addresses: members, votes: [2, 1] })).rejects.toThrow(/names a different list/)
  })
})

describe('voting waits for labels that can be relied on', () => {
  it('needs verified labels, one per option', () => {
    expect(labelsProblemOf({ data: doc(['Yes', 'No']) }, 2)).toBeUndefined()
    expect(labelsProblemOf({ data: doc(['Yes', 'No']) }, 3)).toMatch(/list 2 options but the ballot has 3/)
    expect(labelsProblemOf({ error: new Error('mismatch') }, 2)).toMatch(/could not be loaded and checked/)
    expect(labelsProblemOf({}, 2)).toMatch(/Checking/)
  })
})
