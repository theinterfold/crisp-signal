/*
 * Polls are unlisted: creators share a poll's link, and the landing page shows only polls the operator features. Both lists are poll
 * ids on this build's board, set per deployment (one build serves one network), each a comma-separated list of decimal ids:
 *   - `VITE_FEATURED_POLLS`: the polls the landing page shows, in this order.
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

/** What is wrong with the curation variables, for the build to fail on. */
export function curationProblems(env: Record<string, string | undefined>): string[] {
  return (['VITE_FEATURED_POLLS', 'VITE_HIDDEN_POLLS'] as const).flatMap((name) => {
    try {
      parsePollIds(name, env[name])
      return []
    } catch (e) {
      return [(e as Error).message]
    }
  })
}

/** The poll id in what someone pastes to open a poll: `12`, `#12`, or a link ending in `/poll/12`. */
export function parsePollRef(input: string): bigint | undefined {
  const text = input.trim()
  const match = /^#?(\d+)$/.exec(text) ?? /\/poll\/(\d+)\/?(?:[?#].*)?$/.exec(text)
  return match ? BigInt(match[1]) : undefined
}
