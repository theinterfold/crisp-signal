import { Link, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus } from '@phosphor-icons/react'
import { MiniBar, Notice, PhaseBadge } from '../components/PollBits'
import { eligibilityChips, errorMessage, timing } from '../lib/format'
import { useNow } from '../lib/clock'
import {
  countByFilter,
  FILTER_EMPTY,
  FILTER_LABEL,
  FILTERS,
  matchesFilter,
  parseFilter,
  parseSort,
  SORT_LABEL,
  SORTS,
  sortPolls,
  type Filter,
  type Sort,
} from '../lib/filters'
import { fetchMetadata } from '../lib/ipfs'
import { phaseOf, type Phase } from '../lib/phase'
import { usePolls, type Poll } from '../lib/polls'

export function PollsPage() {
  const polls = usePolls()
  const [params, setParams] = useSearchParams()
  const filter = parseFilter(params.get('status'))
  const sort = parseSort(params.get('sort'))

  // Every card follows the clock: a poll's phase changes when voting opens or closes, and the list is re-read then.
  const queryClient = useQueryClient()
  const boundaries = (polls.data ?? []).flatMap((poll) => [poll.opensAt, poll.closesAt])
  const now = useNow(boundaries, () => queryClient.invalidateQueries({ queryKey: ['polls'] }))
  const items = (polls.data ?? []).map((poll) => ({ poll, phase: phaseOf(poll, now) }))
  const counts = countByFilter(items.map((item) => item.phase))
  const shown = sortPolls(
    items.filter((item) => matchesFilter(item.phase, filter)),
    sort,
    now,
  )

  // Defaults stay out of the URL; each change is a history entry, so Back undoes it.
  const update = (next: { status?: Filter; sort?: Sort }) => {
    const status = next.status ?? filter
    const order = next.sort ?? sort
    const query = new URLSearchParams()
    if (status !== 'all') query.set('status', status)
    if (order !== 'newest') query.set('sort', order)
    setParams(query)
  }

  return (
    <>
      <div className="page-head">
        <div>
          <span className="eyebrow">CRISP Signal</span>
          <h1 style={{ marginTop: 8 }}>Polls</h1>
          <p>
            Secret-ballot signalling with verified eligibility. Each eligible passport or national ID counts for one
            encrypted vote; only the final tally is ever decrypted. <Link to="/about">How it works</Link>
          </p>
        </div>
        <Link to="/create" className="btn">
          <Plus size={16} weight="bold" /> New poll
        </Link>
      </div>

      {polls.isPending && <p className="muted">Loading polls…</p>}
      {polls.error && <Notice tone="error">Could not load polls: {errorMessage(polls.error)}</Notice>}
      {polls.data?.length === 0 && (
        <div className="card empty">
          <h2>No polls yet</h2>
          <p>Create the first one: write the question, choose who may vote, and pay the Interfold committee fee.</p>
          <Link to="/create" className="btn">
            Create a poll
          </Link>
        </div>
      )}
      {polls.data && polls.data.length > 0 && (
        <>
          <div className="list-controls">
            <div className="filter-row" role="group" aria-label="Filter by status">
              {FILTERS.map((f) => (
                <button
                  type="button"
                  key={f}
                  className={`filter-chip${f === filter ? ' active' : ''}`}
                  aria-pressed={f === filter}
                  onClick={() => update({ status: f })}
                >
                  {FILTER_LABEL[f]} <span className="count">{counts[f]}</span>
                </button>
              ))}
            </div>
            <label className="sort-select">
              <span className="sort-label">Sort</span>
              <select value={sort} onChange={(e) => update({ sort: parseSort(e.target.value) })}>
                {SORTS.map((s) => (
                  <option key={s} value={s}>
                    {SORT_LABEL[s]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {shown.length === 0 && (
            <div className="card empty">
              <h2>{FILTER_EMPTY[filter]}</h2>
              <p>Try another filter.</p>
              <button type="button" className="btn secondary" onClick={() => update({ status: 'all' })}>
                Show all polls
              </button>
            </div>
          )}
        </>
      )}
      <div className="poll-list">
        {shown.map(({ poll, phase }) => (
          <PollRow key={poll.id.toString()} poll={poll} phase={phase} now={now} />
        ))}
      </div>
    </>
  )
}

function PollRow({ poll, phase, now }: { poll: Poll; phase: Phase; now: number }) {
  const metadata = useQuery({ queryKey: ['metadata', poll.metadataCid], queryFn: () => fetchMetadata(poll.metadataCid), staleTime: Infinity })
  return (
    <Link to={`/poll/${poll.id}`} className="poll-row">
      <div>
        <div className="row">
          <PhaseBadge phase={phase} />
          <span className="eyebrow">#{poll.id.toString()}</span>
          {metadata.data?.organisation && <span className="eyebrow">· {metadata.data.organisation}</span>}
        </div>
        <h3>{metadata.data?.title ?? (metadata.error ? 'Metadata unavailable' : 'Loading…')}</h3>
        {metadata.data && <p className="desc">{metadata.data.description}</p>}
        <div className="chips" style={{ marginTop: 12 }}>
          {eligibilityChips(poll.rules).map((chip) => (
            <span className="chip" key={chip}>
              {chip}
            </span>
          ))}
        </div>
      </div>
      <div className="poll-side">
        <span className="small">{timing(phase, poll.opensAt, poll.closesAt, now)}</span>
        <div className="stat-line">
          Options <strong>{poll.numOptions}</strong>
        </div>
        {poll.tally && <MiniBar tally={poll.tally} />}
      </div>
    </Link>
  )
}
