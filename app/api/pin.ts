// Vercel function: pins a poll's metadata on Pinata, so the Pinata key never reaches the browser.
// It pins only documents that parse as CRISP Signal polls within the form's limits.
// Vercel runs this as plain Node ESM, which needs the file extension; TypeScript and Vite map it to .ts.
import { parseMetadata } from '../src/lib/metadata.js'
import { callerIp, fromOwnSite, PinLimiter } from './_guard.js'

const MAX_BODY_BYTES = 16 * 1024

const json = (status: number, body: Record<string, string>, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

const limiter = new PinLimiter()

export async function POST(request: Request): Promise<Response> {
  const jwt = process.env.PINATA_JWT
  if (!jwt) return json(503, { error: 'IPFS uploads are not configured on this deployment (PINATA_JWT).' })

  // Before anything is read or spent: only the site's own pages, only JSON, only a body that can be a poll document, at a bounded rate.
  if (!fromOwnSite(request, process.env.PIN_ALLOWED_ORIGINS)) return json(403, { error: 'Poll details can only be published from this site.' })
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return json(415, { error: 'The request must be application/json.' })
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'Poll metadata is too large.' })
  const wait = limiter.take(callerIp(request.headers))
  if (wait > 0) return json(429, { error: 'Too many polls were published from here; try again later.' }, { 'Retry-After': String(wait) })

  const raw = await request.text()
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return json(413, { error: 'Poll metadata is too large.' })

  let metadata
  try {
    metadata = parseMetadata(JSON.parse(raw))
  } catch {
    return json(400, { error: 'The request is not a CRISP Signal poll document.' })
  }

  const res = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({
      pinataContent: metadata,
      pinataMetadata: { name: `crisp-signal: ${metadata.title.slice(0, 80)}` },
      pinataOptions: { cidVersion: 1 },
    }),
  })
  if (!res.ok) return json(502, { error: `Pinata answered ${res.status}.` })
  const pinned: unknown = await res.json()
  const cid = typeof pinned === 'object' && pinned !== null && 'IpfsHash' in pinned ? pinned.IpfsHash : undefined
  if (typeof cid !== 'string') return json(502, { error: 'Pinata returned no CID.' })
  return json(200, { cid })
}
