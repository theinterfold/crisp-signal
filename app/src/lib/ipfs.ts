import { IPFS_GATEWAY } from '../config'
import { assertBytesMatchCid, rawCid } from './cid'
import { canonicalMetadataJson, parseMetadata, type PollMetadata } from './metadata'

const cache = new Map<string, Promise<PollMetadata>>()

/** A poll document is a few kB (`LIMITS`): a gateway answer far beyond that is not one. */
const MAX_DOCUMENT_BYTES = 32 * 1024

/**
 * Reads a poll document from the gateway and checks the bytes against the CID before believing them: the gateway is not trusted, and
 * the labels on the ballot's options are whatever it says unless the content is hashed. A CID this app cannot verify is refused.
 */
async function fetchVerified(cid: string): Promise<PollMetadata> {
  const res = await fetch(`${IPFS_GATEWAY}${encodeURIComponent(cid)}`)
  if (!res.ok) throw new Error(`IPFS gateway answered ${res.status} for ${cid}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.length > MAX_DOCUMENT_BYTES) throw new Error('The IPFS gateway returned more than a poll document can be.')
  await assertBytesMatchCid(cid, bytes)
  return parseMetadata(JSON.parse(new TextDecoder().decode(bytes)))
}

/** Content-addressed and verified, so a CID's metadata never changes and is fetched once per session. */
export function fetchMetadata(cid: string): Promise<PollMetadata> {
  let pending = cache.get(cid)
  if (!pending) {
    pending = fetchVerified(cid)
    pending.catch(() => cache.delete(cid))
    cache.set(cid, pending)
  }
  return pending
}

/**
 * Pins the metadata through the app's /api/pin function, which holds the Pinata key, and checks the CID it returns before the creator
 * pays for a poll that names it: it must be the CID of the document sent (or, if Pinata stored another serialisation of the same
 * document, a CID whose verified content is that document).
 */
export async function uploadMetadata(metadata: PollMetadata): Promise<string> {
  const res = await fetch('/api/pin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(metadata),
  })
  const body: unknown = await res.json().catch(() => null)
  const isObject = typeof body === 'object' && body !== null
  const cid = isObject && 'cid' in body ? body.cid : undefined
  if (!res.ok || typeof cid !== 'string') {
    const error = isObject && 'error' in body ? body.error : undefined
    throw new Error(`Publishing to IPFS failed (${res.status})${typeof error === 'string' ? `: ${error}` : ''}`)
  }
  const canonical = canonicalMetadataJson(metadata)
  if (cid !== (await rawCid(new TextEncoder().encode(canonical)))) {
    const published = await fetchVerified(cid).catch((error: unknown) => {
      throw new Error(`The CID returned for the poll details could not be checked: ${error instanceof Error ? error.message : String(error)}`)
    })
    if (canonicalMetadataJson(published) !== canonical) throw new Error('The CID returned for the poll details names a different document than the one sent.')
  }
  cache.set(cid, Promise.resolve(metadata))
  return cid
}
