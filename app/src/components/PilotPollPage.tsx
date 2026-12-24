import { lazy, Suspense, useEffect, type ReactNode } from 'react'
import { Link, useLocation, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft } from '@phosphor-icons/react'
import { E3Stage } from '../lib/abi'
import { useNow } from '../lib/clock'
import { errorMessage, formatDate, shortAddress, shortHex, timing } from '../lib/format'
import { fetchMetadata } from '../lib/ipfs'
import { labelsProblemOf } from '../lib/metadata'
import { phaseOf, type Phase } from '../lib/phase'
import { pilotPollKey, usePilotPoll, type PilotPath, type PilotPoll } from '../lib/pilot'
import { isUnknownPoll } from '../lib/polls'
import { ExplorerLink } from './ExplorerLink'
import { Notice, PhaseBadge, Results } from './PollBits'
import { ResultStatus } from './ResultStatus'
import { ShareLink } from './ShareLink'

const RefundClaim = lazy(() => import('./CreatorRefund').then((m) => ({ default: m.RefundClaim })))

export type BallotProps<P> = { poll: P; phase: Phase; options: string[]; title: string; labelsProblem?: string }

/** The page of a testnet pilot's poll. The kinds differ in who can vote and in how. */
export function PilotPollPage<P extends PilotPoll>({
  path,
  kind,
  load,
  voters,
  panel,
  details,
}: {
  path: PilotPath
  /** Names the kind of poll in "… poll #3". */
  kind: string
  load: (id: bigint) => Promise<P>
  voters: (poll: P) => ReactNode
  panel: (props: BallotProps<P>) => ReactNode
  /** Rows of the details table that only this kind has. */
  details: (poll: P) => ReactNode
}) {
  const raw = useParams().id
  const id = raw && /^\d+$/.test(raw) ? BigInt(raw) : undefined
  const created = (useLocation().state as { created?: boolean } | null)?.created === true
  const poll = usePilotPoll(path, id, load)
  const metadata = useQuery({
    queryKey: ['metadata', poll.data?.metadataCid],
    queryFn: () => fetchMetadata(poll.data!.metadataCid),
    enabled: Boolean(poll.data),
    staleTime: Infinity,
  })
  const queryClient = useQueryClient()
  const now = useNow(poll.data ? [poll.data.opensAt, poll.data.closesAt] : [], () => queryClient.invalidateQueries({ queryKey: pilotPollKey(path, id) }))
  useEffect(() => {
    const robots = document.createElement('meta')
    robots.name = 'robots'
    robots.content = 'noindex'
    document.head.appendChild(robots)
    return () => robots.remove()
  }, [])

  if (id === undefined) return <Notice tone="error">That is not a poll id.</Notice>
  if (poll.error && isUnknownPoll(poll.error)) return <Notice tone="error">There is no {kind.toLowerCase()} poll #{id.toString()}. Check the link you were given.</Notice>
  if (!poll.data)
    return poll.error ? (
      <Notice tone="error">
        Could not load poll #{id.toString()}: {errorMessage(poll.error)}
      </Notice>
    ) : (
      <p className="muted">Loading poll…</p>
    )

  const p = poll.data
  const phase = phaseOf(p, now)
  const options = metadata.data?.options ?? Array.from({ length: p.numOptions }, (_, i) => `Option ${i + 1}`)
  const title = metadata.data?.title ?? `Poll #${p.id}`
  return (
    <>
      <Link to="/" className="crumb">
        <ArrowLeft size={14} /> Home
      </Link>
      <div className="detail-grid">
        <div>
          <section className="card poll-head">
            <div className="row">
              <PhaseBadge phase={phase} />
              <span className="eyebrow">
                {kind} poll #{p.id.toString()}
                {metadata.data?.organisation && ` · ${metadata.data.organisation}`}
              </span>
            </div>
            <h1>{title}</h1>
            <p className="meta">
              {timing(phase, p.opensAt, p.closesAt, now)} · Created by <ExplorerLink chain="l1" kind="address" id={p.creator} label={shortAddress(p.creator)} />
            </p>
            {created && <Notice tone="success">Your poll is created. It is unlisted: share this link with your voters.</Notice>}
            <ShareLink path={`/${path}/${p.id}`} />
            {metadata.error && <Notice tone="warning">Poll details could not be loaded from IPFS: {errorMessage(metadata.error)}</Notice>}
            {metadata.data?.description && <p className="prose">{metadata.data.description}</p>}
            <hr className="divider" />
            <div className="stack" style={{ gap: 12 }}>
              <span className="section-label" style={{ marginBottom: 0 }}>
                Who can vote
              </span>
              {voters(p)}
            </div>
          </section>

          <section className="card">
            <div className="card-title">
              <h2>Results</h2>
            </div>
            {p.tally ? <Results options={options} tally={p.tally} /> : <Pending poll={p} phase={phase} now={now} />}
          </section>

          <Details poll={p}>{details(p)}</Details>
        </div>
        <aside className="detail-aside">
          <section className="card" key={p.e3Id.toString()}>
            {panel({ poll: p, phase, options, title, labelsProblem: labelsProblemOf(metadata, p.numOptions) })}
          </section>
          {p.stage === E3Stage.Failed && (
            <Suspense fallback={null}>
              <RefundClaim poll={p} board={p.board} settle={p.e3Id} />
            </Suspense>
          )}
        </aside>
      </div>
    </>
  )
}

function Pending({ poll, phase, now }: { poll: PilotPoll; phase: Phase; now: number }) {
  if (phase === 'tallying' || phase === 'decrypting') return <ResultStatus poll={poll} now={now} />
  const text: Partial<Record<Phase, string>> = {
    'no-ballots': 'No ballots were cast.',
    failed: 'This round failed before producing a result.',
    stalled: 'The committee published no key before the window closed, so no ballots could be cast.',
  }
  return <p className="muted small">{text[phase] ?? 'Ballots stay encrypted. Only the total is revealed, after voting closes.'}</p>
}

function Details({ poll, children }: { poll: PilotPoll; children: ReactNode }) {
  return (
    <section className="card">
      <details className="fold plain">
        <summary>Details</summary>
        <dl className="kv">
          <dt>Created</dt>
          <dd>{formatDate(poll.createdAt)}</dd>
          <dt>Voting opens</dt>
          <dd>{formatDate(poll.opensAt)}</dd>
          <dt>Voting closes</dt>
          <dd>{formatDate(poll.closesAt)}</dd>
          <dt>Ballots and masks</dt>
          <dd>{poll.rootSubmitted ? poll.numInputs : (poll.aztec?.inputs ?? 'The Aztec node cannot be read')}</dd>
          {children}
          <dt>Interfold E3</dt>
          <dd className="mono" title={poll.e3Id.toString()}>
            {shortHex(poll.e3Id.toString())}
          </dd>
          <dt>Poll board</dt>
          <dd>
            <ExplorerLink chain="l1" kind="address" id={poll.board} label={shortAddress(poll.board)} />
          </dd>
          <dt>CRISP program</dt>
          <dd>
            <ExplorerLink chain="l1" kind="address" id={poll.program} label={shortAddress(poll.program)} />
          </dd>
          <dt>Aztec contract</dt>
          <dd>
            <ExplorerLink chain="aztec" kind="contract" id={poll.aztecContract} />
          </dd>
          <dt>Metadata</dt>
          <dd className="mono" title={poll.metadataCid}>
            {shortHex(poll.metadataCid)}
          </dd>
        </dl>
      </details>
    </section>
  )
}
