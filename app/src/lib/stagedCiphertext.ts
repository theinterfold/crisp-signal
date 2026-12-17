import { keccak256, type Hex } from 'viem'
import { CRISP_SERVER_URL } from '../config'

/** A secure-8192 ciphertext is 368,666 bytes (README); nothing larger is one. */
export const MAX_CIPHERTEXT_BYTES = 1024 * 1024
/** A ciphertext is a few hundred kB: a server that has not answered with it in this long is not going to. */
export const STAGED_FETCH_TIMEOUT_MS = 30_000

/**
 * The bytes of an input the CRISP server staged and attested, by their keccak256, whether or not Aztec has proven their epoch yet: every
 * voter, not only the one who staged them, can then extend the slot at once.
 *
 * The route is CRISP's `GET /availability/objects/{hash}?e3_id={decimal e3 id}` (CRISP #69): `hash` is `0x` + 64 hex digits, the answer is
 * 200 `application/octet-stream` with the staged bytes, and 400, 404, 429 and 500 are all "not available from here". The bytes are
 * checked against the hash, so the server is not trusted for them; any failure (status, hash, size, timeout, network) is `undefined`.
 *
 * The body is read as a stream and abandoned the moment it passes the size limit, and the whole request is cut off after the timeout,
 * so a server cannot make the browser hold or wait for more than a ciphertext.
 */
export async function fetchStagedCiphertext(
  e3Id: bigint,
  hash: Hex,
  { baseUrl = CRISP_SERVER_URL, timeoutMs = STAGED_FETCH_TIMEOUT_MS, maxBytes = MAX_CIPHERTEXT_BYTES }: { baseUrl?: string; timeoutMs?: number; maxBytes?: number } = {},
): Promise<Uint8Array | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${baseUrl}/availability/objects/${hash}?e3_id=${e3Id}`, { headers: { Accept: 'application/octet-stream' }, signal: controller.signal })
    if (!res.ok) return undefined
    if (Number(res.headers.get('content-length') ?? 0) > maxBytes) return undefined
    const chunks: Uint8Array[] = []
    let length = 0
    const reader = res.body?.getReader()
    if (!reader) return undefined
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > maxBytes) {
        controller.abort()
        console.warn('The CRISP server sent more than a ciphertext can be', hash)
        return undefined
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(length)
    let at = 0
    for (const chunk of chunks) {
      bytes.set(chunk, at)
      at += chunk.length
    }
    if (keccak256(bytes) !== hash) {
      console.warn('The CRISP server returned bytes that are not the staged input', hash)
      return undefined
    }
    return bytes
  } catch (error) {
    console.warn('Could not fetch the staged input from the CRISP server', error)
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
