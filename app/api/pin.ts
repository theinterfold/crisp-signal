// Vercel function: pins a poll's metadata or, with `?kind=voters` on testnet, its voter list on Pinata, so the Pinata key never
// reaches the browser. It pins only documents that parse as one of the two within the form's limits.
// Vercel runs this as plain Node ESM, which needs the file extension; TypeScript and Vite map it to .ts.
import { parseMetadata } from '../src/lib/metadata.js'
import { MAX_LIST_BYTES, parseVoterList } from '../src/lib/voterList.js'
import { callerIp, fromOwnSite, MAX_BODY_BYTES, PinLimiter, readBoundedText } from './_guard.js'

const json = (status: number, body: Record<string, string>, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

const limiter = new PinLimiter()

export async function POST(request: Request): Promise<Response> {
  const jwt = process.env.PINATA_JWT
  if (!jwt) return json(503, { error: 'IPFS uploads are not configured on this deployment (PINATA_JWT).' })

  const isVoterList = new URL(request.url).searchParams.get('kind') === 'voters'
  if (isVoterList && process.env.VITE_NETWORK === 'mainnet') return json(404, { error: 'This site has no voter-list polls.' })
  const maxBytes = isVoterList ? MAX_LIST_BYTES : MAX_BODY_BYTES

  // Before anything is read or spent: only the site's own pages, only JSON, only a body that can be a poll document, at a bounded rate.
  if (!fromOwnSite(request, process.env.PIN_ALLOWED_ORIGINS)) return json(403, { error: 'Poll details can only be published from this site.' })
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return json(415, { error: 'The request must be application/json.' })
  if (Number(request.headers.get('content-length') ?? 0) > maxBytes) return json(413, { error: 'The document is too large.' })
  const wait = limiter.take(callerIp(request.headers))
  if (wait > 0) return json(429, { error: 'Too many polls were published from here; try again later.' }, { 'Retry-After': String(wait) })

  const raw = await readBoundedText(request, maxBytes)
  if (raw === undefined) return json(413, { error: 'The document is too large.' })

  let content
  let name
  try {
    const document: unknown = JSON.parse(raw)
    if (isVoterList) {
      const list = parseVoterList(document)
      content = list
      name = `voter list (${list.addresses.length})`
    } else {
      const metadata = parseMetadata(document)
      content = metadata
      name = metadata.title.slice(0, 80)
    }
  } catch {
    return json(400, { error: 'The request is not a CRISP Poll document.' })
  }

  const res = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({
      pinataContent: content,
      pinataMetadata: { name: `crisp-signal: ${name}` },
      pinataOptions: { cidVersion: 1 },
    }),
  })
  if (!res.ok) return json(502, { error: `Pinata answered ${res.status}.` })
  const pinned: unknown = await res.json()
  const cid = typeof pinned === 'object' && pinned !== null && 'IpfsHash' in pinned ? pinned.IpfsHash : undefined
  if (typeof cid !== 'string') return json(502, { error: 'Pinata returned no CID.' })
  return json(200, { cid })
}
