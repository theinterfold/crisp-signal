import { afterEach, describe, expect, it, vi } from 'vitest'
import { bytesToHex, keccak256 } from 'viem'
import { fetchStagedCiphertext } from './stagedCiphertext'

afterEach(() => vi.unstubAllGlobals())

const bytes = new Uint8Array(5000).map((_, i) => i % 251)
const hash = keccak256(bytesToHex(bytes))
const serve = (response: () => Response) => {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    void init
    return response()
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const options = { baseUrl: 'https://crisp.example.org/aztec', timeoutMs: 200, maxBytes: 10_000 }

describe('the staged ciphertext of an input', () => {
  it('asks the route CRISP defines and returns bytes that hash to the input', async () => {
    const fetchMock = serve(() => new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }))
    await expect(fetchStagedCiphertext(1234567890123456789012n, hash, options)).resolves.toEqual(bytes)
    expect(fetchMock.mock.calls[0][0]).toBe(`https://crisp.example.org/aztec/availability/objects/${hash}?e3_id=1234567890123456789012`)
  })

  it.each([404, 429, 500, 400])('answers undefined for a %i, so the caller falls back', async (status) => {
    serve(() => new Response('no', { status }))
    await expect(fetchStagedCiphertext(1n, hash, options)).resolves.toBeUndefined()
  })

  it('refuses bytes that do not hash to the input', async () => {
    serve(() => new Response(bytes.slice(1)))
    await expect(fetchStagedCiphertext(1n, hash, options)).resolves.toBeUndefined()
  })

  it('stops reading a body that passes the size limit, whatever it declares', async () => {
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1000
        controller.enqueue(new Uint8Array(1000))
      },
    })
    serve(() => new Response(endless))
    await expect(fetchStagedCiphertext(1n, hash, options)).resolves.toBeUndefined()
    expect(pulled).toBeLessThan(40_000)
  })

  it('refuses a declared size over the limit without reading the body', async () => {
    serve(() => new Response(bytes, { headers: { 'Content-Length': '99999999' } }))
    await expect(fetchStagedCiphertext(1n, hash, options)).resolves.toBeUndefined()
  })

  it('gives up on a server that does not answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))),
    )
    await expect(fetchStagedCiphertext(1n, hash, options)).resolves.toBeUndefined()
  })

  it('gives up on a body that stalls half way', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        // What a real fetch does: the body stream errors when the request is aborted.
        const stalled = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.slice(0, 100))
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
          },
        })
        return new Response(stalled)
      }),
    )
    await expect(fetchStagedCiphertext(1n, hash, options)).resolves.toBeUndefined()
  })
})
