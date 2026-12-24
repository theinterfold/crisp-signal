import { useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus } from '@phosphor-icons/react'
import { MiniBar, Notice, PhaseBadge } from '../components/PollBits'
import { parsePollRef } from '../curation'
import { GATES, MEMBERS, SIBLING_SITE } from '../config'
import { eligibilityChips, errorMessage, timing } from '../lib/format'
import { useNow } from '../lib/clock'
import { fetchMetadata } from '../lib/ipfs'
import { phaseOf, type Phase } from '../lib/phase'
import { useFeaturedPolls, type FeaturedPoll } from '../lib/polls'

/** Polls are unlisted: the landing page shows the featured ones and opens any other from its link or number. */
export function PollsPage() {
  const polls = useFeaturedPolls()

  // Every card follows the clock: a poll's phase changes when voting opens or closes, and the list is re-read then.
  const queryClient = useQueryClient()
  const boundaries = (polls.data ?? []).flatMap((poll) => [poll.opensAt, poll.closesAt])
  const now = useNow(boundaries, () => queryClient.invalidateQueries({ queryKey: ['polls'] }))

  return (
    <>
      <header className="hero">
        <h1>Private polls. Verified people.</h1>
        <p>One person, one secret vote. Only the total is revealed.</p>
        <Link to="/create" className="btn">
          <Plus size={16} weight="bold" /> New poll
        </Link>
      </header>

      <OpenPoll />

      <span className="section-label">Featured polls</span>
      {polls.isPending && <p className="muted">Loading polls…</p>}
      {polls.error && <Notice tone="error">Could not load polls: {errorMessage(polls.error)}</Notice>}
      {polls.data?.length === 0 && (
        <div className="card empty">
          <h2>No featured polls right now</h2>
          <p>Polls are shared by link. Open one above, or create your own and share its link.</p>
        </div>
      )}
      {polls.data && polls.data.length > 0 && (
        <section className="card flush">
          <div className="poll-list">
            {polls.data.map((poll) => (
              <PollRow key={`${poll.path}/${poll.id}`} poll={poll} phase={phaseOf(poll, now)} now={now} />
            ))}
          </div>
        </section>
      )}
    </>
  )
}

/** Opens a poll someone shared: its link, or its number. */
function OpenPoll() {
  const navigate = useNavigate()
  const [value, setValue] = useState('')
  const [invalid, setInvalid] = useState(false)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const ref = parsePollRef(value, window.location.host, new URL(SIBLING_SITE.url).host, [...(MEMBERS ? ['list'] : []), ...(GATES ? ['gated'] : [])])
    setInvalid(ref === undefined)
    if (ref === undefined) return
    // A link to another site (the other network's board) opens there: the same id here would be another poll.
    if ('url' in ref) window.location.assign(ref.url)
    else navigate(`/${ref.path}/${ref.id}`)
  }
  return (
    <form className="card field" onSubmit={submit}>
      <label htmlFor="open-poll">Have a poll link?</label>
      <div className="input-group">
        <input id="open-poll" className="input" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Paste a poll link or number" autoComplete="off" />
        <button type="submit" className="btn secondary">
          Open
        </button>
      </div>
      {invalid && <span className="hint error">That is not a poll link or number.</span>}
    </form>
  )
}

/** The pilots number their polls from 0 too, so the kind goes with the number. */
const KIND = { poll: '', list: 'Voter-list poll ', gated: 'Gated poll ' }

/** Who can vote. The conditions of a gated poll take the Aztec SDK to read, so its page tells them. */
const chipsOf = (poll: FeaturedPoll) => (poll.path === 'poll' ? eligibilityChips(poll.rules) : [poll.path === 'list' ? 'Voter list' : 'Entry conditions'])

function PollRow({ poll, phase, now }: { poll: FeaturedPoll; phase: Phase; now: number }) {
  const metadata = useQuery({
    queryKey: ['metadata', poll.metadataCid],
    queryFn: () => fetchMetadata(poll.metadataCid),
    staleTime: Infinity,
  })
  return (
    <Link to={`/${poll.path}/${poll.id}`} className="poll-row">
      <div>
        <div className="row">
          <PhaseBadge phase={phase} />
          <span className="eyebrow">
            {KIND[poll.path]}#{poll.id.toString()}
            {metadata.data?.organisation && ` · ${metadata.data.organisation}`}
          </span>
        </div>
        <h3>{metadata.data?.title ?? (metadata.error ? 'Metadata unavailable' : 'Loading…')}</h3>
        {metadata.data && <p className="desc">{metadata.data.description}</p>}
        <div className="chips" style={{ marginTop: 14 }}>
          {chipsOf(poll).map((chip) => (
            <span className="chip" key={chip}>
              {chip}
            </span>
          ))}
        </div>
      </div>
      <div className="poll-side">
        <span className="timing">{timing(phase, poll.opensAt, poll.closesAt, now)}</span>
        {poll.tally && <MiniBar tally={poll.tally} />}
      </div>
    </Link>
  )
}
