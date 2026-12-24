import { IPFS_GATEWAY } from '../config'
import { assertBytesMatchCid, rawCid } from './cid'
import { canonicalMetadataJson, parseMetadata, type PollMetadata } from './metadata'
import { MAX_LIST_BYTES, parseVoterList, type VoterListDocument, type VoterVotes } from './voterList'

const cache = new Map<string, Promise<PollMetadata>>()

/** A poll document is a few kB (`LIMITS`): a gateway answer far beyond that is not one. */
const MAX_DOCUMENT_BYTES = 32 * 1024

/**
 * Reads a document from the gateway and checks the bytes against the CID before believing them: the gateway is not trusted, and
 * the labels on the ballot's options are whatever it says unless the content is hashed. A CID this app cannot verify is refused.
 */
async function fetchVerified(cid: string, maxBytes = MAX_DOCUMENT_BYTES): Promise<unknown> {
  const res = await fetch(`${IPFS_GATEWAY}${encodeURIComponent(cid)}`)
  if (!res.ok) throw new Error(`IPFS gateway answered ${res.status} for ${cid}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.length > maxBytes) throw new Error('The IPFS gateway returned more than a poll document can be.')
  await assertBytesMatchCid(cid, bytes)
  return JSON.parse(new TextDecoder().decode(bytes))
}

/** Content-addressed and verified, so a CID's metadata never changes and is fetched once per session. */
export function fetchMetadata(cid: string): Promise<PollMetadata> {
  let pending = cache.get(cid)
  if (!pending) {
    pending = fetchVerified(cid).then(parseMetadata)
    pending.catch(() => cache.delete(cid))
    cache.set(cid, pending)
  }
  return pending
}

/** Pins a document through the app's /api/pin function, which holds the Pinata key. */
async function pin(url: string, document: PollMetadata | VoterListDocument): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(document),
  })
  const body: unknown = await res.json().catch(() => null)
  const isObject = typeof body === 'object' && body !== null
  const cid = isObject && 'cid' in body ? body.cid : undefined
  if (!res.ok || typeof cid !== 'string') {
    const error = isObject && 'error' in body ? body.error : undefined
    throw new Error(`Publishing to IPFS failed (${res.status})${typeof error === 'string' ? `: ${error}` : ''}`)
  }
  return cid
}

/**
 * Pins the metadata and checks the CID it returns before the creator
 * pays for a poll that names it: it must be the CID of the document sent (or, if Pinata stored another serialisation of the same
 * document, a CID whose verified content is that document).
 */
export async function uploadMetadata(metadata: PollMetadata): Promise<string> {
  const cid = await pin('/api/pin', metadata)
  const canonical = canonicalMetadataJson(metadata)
  if (cid !== (await rawCid(new TextEncoder().encode(canonical)))) {
    const published = await fetchVerified(cid).then(parseMetadata).catch((error: unknown) => {
      throw new Error(`The CID returned for the poll details could not be checked: ${error instanceof Error ? error.message : String(error)}`)
    })
    if (canonicalMetadataJson(published) !== canonical) throw new Error('The CID returned for the poll details names a different document than the one sent.')
  }
  cache.set(cid, Promise.resolve(metadata))
  return cid
}

export const fetchVoterList = async (cid: string): Promise<VoterListDocument> => parseVoterList(await fetchVerified(cid, MAX_LIST_BYTES))

/**
 * Pins a voter list and reads it back before the creator pays: the CRISP server gets it from the public gateway too, and a poll whose
 * list nobody can read takes no votes.
 */
export async function uploadVoterList({ addresses, votes }: VoterVotes): Promise<string> {
  const cid = await pin('/api/pin?kind=voters', { schema: 'crisp-signal/voters@1', addresses, votes })
  const published = await fetchVoterList(cid).catch((error: unknown) => {
    throw new Error(`The voter list was published but could not be read back from IPFS, so no poll was created: ${error instanceof Error ? error.message : String(error)}`)
  })
  if (published.addresses.join() !== addresses.join() || published.votes?.join() !== votes?.join()) throw new Error('The CID returned for the voter list names a different list than the one sent.')
  return cid
}
