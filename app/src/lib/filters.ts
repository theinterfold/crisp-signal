import type { Phase } from './phase'

/** The status filters of the poll list, in display order. */
export const FILTERS = ['all', 'open', 'upcoming', 'counting', 'results', 'no-ballots', 'failed'] as const
export type Filter = (typeof FILTERS)[number]

export const FILTER_LABEL: Record<Filter, string> = {
  all: 'All',
  open: 'Open',
  upcoming: 'Upcoming',
  counting: 'Counting',
  results: 'Results',
  'no-ballots': 'No ballots',
  failed: 'Failed',
}

export const FILTER_EMPTY: Record<Filter, string> = {
  all: 'No polls yet',
  open: 'No open polls',
  upcoming: 'No upcoming polls',
  counting: 'No polls are being counted',
  results: 'No polls with results yet',
  'no-ballots': 'No polls closed without ballots',
  failed: 'No failed polls',
}

export const SORTS = ['newest', 'closing', 'closed'] as const
export type Sort = (typeof SORTS)[number]

export const SORT_LABEL: Record<Sort, string> = {
  newest: 'Newest first',
  closing: 'Closing soon',
  closed: 'Recently closed',
}

const FILTER_PHASES: Record<Exclude<Filter, 'all'>, readonly Phase[]> = {
  open: ['open'],
  upcoming: ['preparing', 'scheduled'],
  counting: ['tallying', 'decrypting'],
  results: ['final'],
  'no-ballots': ['no-ballots'],
  failed: ['failed', 'stalled'],
}

export const matchesFilter = (phase: Phase, filter: Filter) => filter === 'all' || FILTER_PHASES[filter].includes(phase)

export const parseFilter = (raw: string | null): Filter => FILTERS.find((f) => f === raw) ?? 'all'
export const parseSort = (raw: string | null): Sort => SORTS.find((s) => s === raw) ?? 'newest'

type Item = { createdAt: number; closesAt: number }

const isLive = (phase: Phase) => phase === 'open' || phase === 'preparing' || phase === 'scheduled'

/** Newest first by creation; "closing soon" puts open and upcoming polls first, by closing time ascending, then the rest, latest closed first; "recently closed" puts polls already closed first, latest closed first, then the rest by closing time ascending. */
export function sortPolls<T extends Item>(items: readonly { poll: T; phase: Phase }[], sort: Sort, now: number) {
  const byNewest = (a: { poll: T }, b: { poll: T }) => b.poll.createdAt - a.poll.createdAt
  const copy = [...items]
  switch (sort) {
    case 'closing':
      return copy.sort((a, b) => {
        const la = isLive(a.phase)
        const lb = isLive(b.phase)
        if (la !== lb) return la ? -1 : 1
        const d = la ? a.poll.closesAt - b.poll.closesAt : b.poll.closesAt - a.poll.closesAt
        return d || byNewest(a, b)
      })
    case 'closed':
      return copy.sort((a, b) => {
        const ca = a.poll.closesAt <= now
        const cb = b.poll.closesAt <= now
        if (ca !== cb) return ca ? -1 : 1
        const d = ca ? b.poll.closesAt - a.poll.closesAt : a.poll.closesAt - b.poll.closesAt
        return d || byNewest(a, b)
      })
    default:
      return copy.sort(byNewest)
  }
}

export function countByFilter(phases: readonly Phase[]): Record<Filter, number> {
  const counts = Object.fromEntries(FILTERS.map((f) => [f, 0])) as Record<Filter, number>
  for (const phase of phases) for (const f of FILTERS) if (matchesFilter(phase, f)) counts[f]++
  return counts
}
