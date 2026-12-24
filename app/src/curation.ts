/*
 * Polls are unlisted: creators share a poll's link, and the landing page shows only polls the operator features. Both lists are poll
 * ids on this build's board, set per deployment (one build serves one network), each a comma-separated list of decimal ids:
 *   - `VITE_FEATURED_POLLS`: the polls the landing page shows, in this order. `list/12` and `gated/12` are polls of the testnet pilots,
 *     which have boards of their own.
 *   - `VITE_HIDDEN_POLLS`: polls this site does not show, even by link. They stay public on Ethereum and IPFS.
 */

/** The ids of a comma-separated list; unset or blank is none. Throws, naming the variable, on anything but decimal ids. */
export function parsePollIds(name: string, value: string | undefined): bigint[] {
  if (!value?.trim()) return []
  return value.split(',').map((part) => {
    const id = part.trim()
    if (!/^\d+$/.test(id)) throw new Error(`${name} must be a comma-separated list of poll ids (decimal numbers), not "${part}".`)
    return BigInt(id)
  })
}

export type PollRef = { path: 'poll' | 'list' | 'gated'; id: bigint }

/** The polls of a comma-separated list: ids on this build's board, and `list/<id>` or `gated/<id>` for those of the pilots. */
export function parsePollRefs(name: string, value: string | undefined): PollRef[] {
  if (!value?.trim()) return []
  return value.split(',').map((part) => {
    const match = /^(?:(list|gated)\/)?(\d+)$/.exec(part.trim())
    if (!match) throw new Error(`${name} must be a comma-separated list of poll ids, such as 12, list/12 or gated/12, not "${part}".`)
    return { path: (match[1] ?? 'poll') as PollRef['path'], id: BigInt(match[2]) }
  })
}

/** What is wrong with the curation variables, for the build to fail on. */
export function curationProblems(env: Record<string, string | undefined>): string[] {
  const checks = { VITE_FEATURED_POLLS: parsePollRefs, VITE_HIDDEN_POLLS: parsePollIds }
  return Object.entries(checks).flatMap(([name, parse]) => {
    try {
      parse(name, env[name])
      return []
    } catch (e) {
      return [(e as Error).message]
    }
  })
}

/**
 * Where what someone pastes to open a poll leads: a bare `12` or `#12` is poll 12 here; a link ending in `/poll/12` is poll 12 here
 * when its host is `host` (this site), or that link when its host is `siblingHost` (the other network's site, whose board has its own
 * ids). `/list/12` and `/gated/12` are polls of the testnet pilots, which have boards, and so ids, of their own, on only one of the two sites: this one for those in `pilots`. A link to any other host is not a poll link: the box must not send voters to a site they pasted by mistake or were given.
 */
export function parsePollRef(input: string, host: string, siblingHost: string, pilots: readonly string[]): { id: bigint; path: string } | { url: string } | undefined {
  const text = input.trim()
  const bare = /^#?(\d+)$/.exec(text)
  if (bare) return { id: BigInt(bare[1]), path: 'poll' }
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    return undefined
  }
  const path = /^\/(poll|list|gated)\/(\d+)\/?$/.exec(url.pathname)
  if (!path || (url.protocol !== 'https:' && url.protocol !== 'http:')) return undefined
  if (path[1] !== 'poll' && (url.host === host) !== pilots.includes(path[1])) return undefined
  if (url.host === host) return { id: BigInt(path[2]), path: path[1] }
  return url.host === siblingHost && url.protocol === 'https:' ? { url: url.href } : undefined
}
