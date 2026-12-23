import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const doc = (title = 'Adopt the treaty?') => ({ schema: 'crisp-signal/poll@1', title, description: 'x', organisation: '', options: ['Yes', 'No'] })
const SITE = 'https://poll.theinterfold.com'

const request = (init: { origin?: string | null; type?: string | null; body?: string; ip?: string; length?: string } = {}) => {
  const body = init.body ?? JSON.stringify(doc())
  const headers = new Headers({ 'x-forwarded-for': init.ip ?? '203.0.113.7' })
  if (init.origin !== null) headers.set('Origin', init.origin ?? SITE)
  if (init.type !== null) headers.set('Content-Type', init.type ?? 'application/json')
  if (init.length) headers.set('Content-Length', init.length)
  return new Request(`${SITE}/api/pin`, { method: 'POST', headers, body })
}

let pinned: number
beforeEach(() => {
  vi.resetModules()
  vi.stubEnv('PINATA_JWT', 'jwt-of-the-deployment')
  pinned = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      pinned++
      return new Response(JSON.stringify({ IpfsHash: `cid-${pinned}` }))
    }),
  )
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('/api/pin', () => {
  it('pins a poll document sent by the site itself', async () => {
    const { POST } = await import('../api/pin')
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ cid: 'cid-1' })
  })

  it('refuses another site\'s page, a request without an origin, and anything but JSON, without spending the key', async () => {
    const { POST } = await import('../api/pin')
    expect((await POST(request({ origin: 'https://evil.example' }))).status).toBe(403)
    expect((await POST(request({ origin: null }))).status).toBe(403)
    // A cross-site "simple" request (no preflight) is text/plain.
    expect((await POST(request({ type: 'text/plain' }))).status).toBe(415)
    expect(pinned).toBe(0)
  })

  it('accepts an origin the deployment lists, such as a preview domain', async () => {
    vi.stubEnv('PIN_ALLOWED_ORIGINS', 'https://crisp-signal-git-x.vercel.app, https://other.example')
    const { POST } = await import('../api/pin')
    expect((await POST(request({ origin: 'https://crisp-signal-git-x.vercel.app' }))).status).toBe(200)
  })

  it('caps the size of what it reads', async () => {
    const { POST } = await import('../api/pin')
    expect((await POST(request({ length: String(1024 * 1024) }))).status).toBe(413)
    const big = JSON.stringify({ ...doc(), description: 'é'.repeat(9000) })
    expect((await POST(request({ body: big }))).status).toBe(413)
    expect(pinned).toBe(0)
  })

  it('stops reading a body without a Content-Length once it passes the cap', async () => {
    const { readBoundedText, MAX_BODY_BYTES } = await import('../api/_guard')
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 4096
        controller.enqueue(new Uint8Array(4096))
      },
    })
    const streamed = new Request(`${SITE}/api/pin`, { method: 'POST', body: endless, duplex: 'half' } as RequestInit)
    await expect(readBoundedText(streamed)).resolves.toBeUndefined()
    expect(pulled).toBeLessThan(MAX_BODY_BYTES + 4 * 65536)
    await expect(readBoundedText(request({ body: JSON.stringify(doc()) }))).resolves.toBe(JSON.stringify(doc()))
  })

  it('pins a voter list where such polls exist, and nothing else as one', async () => {
    const { POST } = await import('../api/pin')
    const { parseMembers } = await import('./lib/voterList')
    const { members } = parseMembers(Array.from({ length: 1000 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`).join(' '))
    const voters = (body: unknown) => {
      const { headers } = request()
      return new Request(`${SITE}/api/pin?kind=voters`, { method: 'POST', headers, body: JSON.stringify(body) })
    }
    const list = { schema: 'crisp-signal/voters@1', addresses: members }
    expect((await POST(voters(list))).status).toBe(200)
    expect((await POST(voters(doc()))).status).toBe(400)
    expect((await POST(voters({ ...list, addresses: ['nope'] }))).status).toBe(400)
    expect((await POST(request({ body: JSON.stringify({ ...list, addresses: members.slice(0, 2) }) }))).status).toBe(400)
    vi.stubEnv('VITE_NETWORK', 'mainnet')
    expect((await POST(voters(list))).status).toBe(404)
    expect(pinned).toBe(1)
  })

  it('limits one caller, not the others, and says when to come back', async () => {
    const { POST } = await import('../api/pin')
    const { MAX_PINS_PER_IP } = await import('../api/_guard')
    for (let i = 0; i < MAX_PINS_PER_IP; i++) expect((await POST(request({ body: JSON.stringify(doc(`poll ${i}`)) }))).status).toBe(200)
    const refused = await POST(request())
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect((await POST(request({ ip: '198.51.100.9' }))).status).toBe(200)
    expect(pinned).toBe(MAX_PINS_PER_IP + 1)
  })

  it('limits the whole instance', async () => {
    const { PinLimiter, MAX_PINS_TOTAL, WINDOW_MS } = await import('../api/_guard')
    const limiter = new PinLimiter()
    for (let i = 0; i < MAX_PINS_TOTAL; i++) expect(limiter.take(`10.0.${Math.floor(i / 250)}.${i % 250}`, 1_000)).toBe(0)
    expect(limiter.take('10.9.9.9', 1_000)).toBeGreaterThan(0)
    // The window slides: an hour later the instance takes pins again.
    expect(limiter.take('10.9.9.9', 1_000 + WINDOW_MS + 1)).toBe(0)
  })
})
