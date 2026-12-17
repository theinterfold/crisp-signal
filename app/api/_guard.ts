// Checks `/api/pin` makes before it spends the deployment's Pinata key. Files starting with `_` are not Vercel functions.

/** The most a poll document can be as a request body (`LIMITS` in `src/lib/metadata.ts`, with room for escapes). */
export const MAX_BODY_BYTES = 16 * 1024

/**
 * The request body as text, read at most `limit` bytes the reader stops and cancels the body the moment it passes
 * the limit, so an oversized (or `Content-Length`-less) body is never held whole. `undefined` means it was too large.
 */
export async function readBoundedText(request: Request, limit = MAX_BODY_BYTES): Promise<string | undefined> {
  const reader = request.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.length
    if (length > limit) {
      await reader.cancel().catch(() => {})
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
  return new TextDecoder().decode(bytes)
}

/** Pins one IP may make per window, on one function instance. */
export const MAX_PINS_PER_IP = 10
/** Pins all callers may make per window, on one function instance. */
export const MAX_PINS_TOTAL = 200
export const WINDOW_MS = 60 * 60 * 1000

/**
 * Sliding-window counters in memory. A serverless platform runs several instances and restarts them, so this bounds a single
 * instance, not the whole deployment: pair it with a rate-limit rule of the platform's firewall (README, "Hosting").
 */
export class PinLimiter {
  private readonly perIp = new Map<string, number[]>()
  private all: number[] = []

  /** Records a pin and returns 0, or returns the seconds to wait when `ip` or the whole instance is over its allowance. */
  take(ip: string, now = Date.now()): number {
    const live = (times: number[]) => times.filter((t) => now - t < WINDOW_MS)
    this.all = live(this.all)
    const mine = live(this.perIp.get(ip) ?? [])
    const oldest = mine.length >= MAX_PINS_PER_IP ? mine[0] : this.all.length >= MAX_PINS_TOTAL ? this.all[0] : undefined
    if (oldest !== undefined) return Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000))
    mine.push(now)
    this.all.push(now)
    this.perIp.set(ip, mine)
    // Forget callers that have gone quiet, so the map cannot grow without bound.
    if (this.perIp.size > 10_000) for (const [key, times] of this.perIp) if (live(times).length === 0) this.perIp.delete(key)
    return 0
  }
}

/** The caller's address as the platform reports it (Vercel overwrites these headers, so a client cannot choose it). */
export function callerIp(headers: Headers): string {
  return (headers.get('x-vercel-forwarded-for') ?? headers.get('x-forwarded-for') ?? headers.get('x-real-ip') ?? 'unknown').split(',')[0].trim()
}

/**
 * Whether the request comes from the site itself: browsers send `Origin` on every cross-origin request and on same-origin POSTs, so
 * another site's page (which cannot forge it) is refused. `PIN_ALLOWED_ORIGINS` (comma separated) adds origins, for a preview domain.
 * A script outside a browser can still set any `Origin`: that is what the rate limit is for.
 */
export function fromOwnSite(request: Request, allowed: string | undefined): boolean {
  const origin = request.headers.get('origin')
  if (!origin) return false
  const own = [new URL(request.url).origin, ...(allowed ?? '').split(',').map((o) => o.trim()).filter(Boolean)]
  return own.includes(origin)
}
