import { lazy, Suspense, useEffect } from 'react'
import { Link, useLocation, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft } from '@phosphor-icons/react'
import { MembersVotePanel } from '../components/MembersVotePanel'
import { ExplorerLink } from '../components/ExplorerLink'
import { Notice, PhaseBadge, Results, StepRow } from '../components/PollBits'
import { ShareLink } from '../components/ShareLink'
import { E3Stage } from '../lib/abi'
import { useNow } from '../lib/clock'
import { errorMessage, formatDate, shortAddress, shortHex, timing } from '../lib/format'
import { fetchMetadata } from '../lib/ipfs'
import { membersConfig, phaseFacts, useMembersPoll, useVoterList, type MembersPoll } from '../lib/members'
import { labelsProblemOf } from '../lib/metadata'
import { phaseOf, type Phase } from '../lib/phase'
import { isUnknownPoll } from '../lib/polls'
import { groupVoters, useSessionNodes } from '../lib/sessionNodes'

const RefundClaim = lazy(() => import('../components/CreatorRefund').then((m) => ({ default: m.RefundClaim })))

/** A poll of the voter-list board (testnet pilot): one ballot per listed address, signed by its wallet. */
export function MembersPollPage() {
  const raw = useParams().id
  const id = raw && /^\d+$/.test(raw) ? BigInt(raw) : undefined
  const created = (useLocation().state as { created?: boolean } | null)?.created === true
  const poll = useMembersPoll(id)
  const metadata = useQuery({
    queryKey: ['metadata', poll.data?.metadataCid],
    queryFn: () => fetchMetadata(poll.data!.metadataCid),
    enabled: Boolean(poll.data),
    staleTime: Infinity,
  })
  const queryClient = useQueryClient()
  const now = useNow(poll.data ? [poll.data.opensAt, poll.data.closesAt] : [], () => queryClient.invalidateQueries({ queryKey: ['members-poll', id?.toString()] }))
  useEffect(() => {
    const robots = document.createElement('meta')
    robots.name = 'robots'
    robots.content = 'noindex'
    document.head.appendChild(robots)
    return () => robots.remove()
  }, [])

  if (id === undefined) return <Notice tone="error">That is not a poll id.</Notice>
  if (poll.error && isUnknownPoll(poll.error)) return <Notice tone="error">There is no voter-list poll #{id.toString()}. Check the link you were given.</Notice>
  if (!poll.data)
    return poll.error ? (
      <Notice tone="error">
        Could not load poll #{id.toString()}: {errorMessage(poll.error)}
      </Notice>
    ) : (
      <p className="muted">Loading poll…</p>
    )

  const p = poll.data
  const phase = phaseOf(phaseFacts(p, now), now)
  const options = metadata.data?.options ?? Array.from({ length: p.numOptions }, (_, i) => `Option ${i + 1}`)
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
                Voter-list poll #{p.id.toString()}
                {metadata.data?.organisation && ` · ${metadata.data.organisation}`}
              </span>
            </div>
            <h1>{metadata.data?.title ?? `Poll #${p.id}`}</h1>
            <p className="meta">
              {timing(phase, p.opensAt, p.closesAt, now)} · Created by <ExplorerLink chain="l1" kind="address" id={p.creator} label={shortAddress(p.creator)} />
            </p>
            {created && <Notice tone="success">Your poll is created. It is unlisted: share this link with your voters.</Notice>}
            <ShareLink path={`/members/${p.id}`} />
            {metadata.error && <Notice tone="warning">Poll details could not be loaded from IPFS: {errorMessage(metadata.error)}</Notice>}
            {metadata.data?.description && <p className="prose">{metadata.data.description}</p>}
            <hr className="divider" />
            <Voters poll={p} />
          </section>

          <section className="card">
            <div className="card-title">
              <h2>Results</h2>
            </div>
            {p.tally ? <Results options={options} tally={p.tally} /> : <Pending poll={p} phase={phase} />}
          </section>

          <Details poll={p} />
        </div>
        <aside className="detail-aside">
          <section className="card">
            <MembersVotePanel key={p.e3Id.toString()} poll={p} phase={phase} options={options} labelsProblem={labelsProblemOf(metadata, p.numOptions)} />
          </section>
          {p.stage === E3Stage.Failed && (
            <Suspense fallback={null}>
              <RefundClaim poll={p} board={membersConfig().board} settle={p.e3Id} />
            </Suspense>
          )}
        </aside>
      </div>
    </>
  )
}

/** Who is on the list, by Session's own contract. The creator's word is never shown as fact. */
function Voters({ poll }: { poll: MembersPoll }) {
  const { data: snapshot, error } = useSessionNodes()
  const { data: list, error: listError } = useVoterList(poll)
  const heading = (
    <span className="section-label" style={{ marginBottom: 0 }}>
      Who can vote
    </span>
  )
  if (!list)
    return (
      <div className="stack" style={{ gap: 12 }}>
        {heading}
        {listError ? <Notice tone="error">The voter list could not be loaded and checked: {errorMessage(listError)}</Notice> : <p className="muted small">Checking the voter list…</p>}
      </div>
    )
  const groups = snapshot && groupVoters(snapshot, list.members)
  const labels = { operator: 'Node operator', contributor: 'Staking contributor', other: 'Added by the creator' }
  return (
    <div className="stack" style={{ gap: 12 }}>
      {heading}
      <div className="chips">
        <span className="chip">
          {list.members.length} {list.members.length === 1 ? 'address' : 'addresses'}, one vote each
        </span>
        {groups && groups.operators > 0 && (
          <span className="chip">
            {groups.operators} of {groups.allOperators} Session node operators
          </span>
        )}
        {groups && groups.contributors > 0 && (
          <span className="chip">
            {groups.contributors} of {groups.allContributors} staking contributors
          </span>
        )}
        {groups && groups.others > 0 && <span className="chip">{groups.others} added by the creator</span>}
      </div>
      {error && <Notice tone="warning">Could not check the list against the Session nodes: {errorMessage(error)}</Notice>}
      {snapshot && groups && groups.operators + groups.contributors > 0 && (
        <p className="muted small">
          Checked by this site against{' '}
          <a href={`https://arbiscan.io/address/${snapshot.contract}`} target="_blank" rel="noreferrer">
            Session's node contract
          </a>{' '}
          at Arbitrum block {snapshot.block}. Later changes to the nodes are not reflected.
        </p>
      )}
      {groups && groups.others > 0 && (
        <Notice>
          <ExplorerLink chain="l1" kind="address" id={poll.creator} label={shortAddress(poll.creator)} /> added {groups.others === list.members.length ? 'every address' : `${groups.others} of the addresses`}. This
          site does not check who they are.
        </Notice>
      )}
      <details className="fold plain">
        <summary>Show the addresses</summary>
        <div className="mono small" style={{ maxHeight: 260, overflow: 'auto', marginTop: 10 }}>
          {list.members.map((member) => (
            <div key={member}>
              {member}
              {groups && <span className="muted"> {labels[groups.of(member)]}</span>}
            </div>
          ))}
        </div>
      </details>
    </div>
  )
}

/** The program keeps three hours after the close to publish the last ballots; the compute and the decryption follow. */
function Pending({ poll, phase }: { poll: MembersPoll; phase: Phase }) {
  if (phase === 'tallying' || phase === 'decrypting')
    return (
      <div className="steps">
        <StepRow index={1} label="Voting closed" state="done" detail={formatDate(poll.closesAt)} />
        <StepRow index={2} label="Publishing and adding up the encrypted ballots" state={phase === 'tallying' ? 'active' : 'done'} detail="Usually 3 to 5 hours after the close" />
        <StepRow index={3} label="Decrypting the total" state={phase === 'decrypting' ? 'active' : 'todo'} />
      </div>
    )
  const text: Partial<Record<Phase, string>> = {
    'no-ballots': 'No ballots were cast.',
    failed: 'This round failed before producing a result.',
    stalled: 'The committee published no key before the window closed, so no ballots could be cast.',
  }
  return <p className="muted small">{text[phase] ?? 'Ballots stay encrypted. Only the total is revealed, after voting closes.'}</p>
}

function Details({ poll }: { poll: MembersPoll }) {
  const { board } = membersConfig()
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
          <dd>{poll.numInputs}</dd>
          <dt>Voter list</dt>
          <dd title={poll.censusCid}>
            <span className="mono">{shortHex(poll.censusCid)}</span>, {poll.postedRoot === 0n ? 'not posted for this round yet' : 'posted for this round'}
          </dd>
          <dt>Interfold E3</dt>
          <dd className="mono" title={poll.e3Id.toString()}>
            {shortHex(poll.e3Id.toString())}
          </dd>
          <dt>Poll board</dt>
          <dd>
            <ExplorerLink chain="l1" kind="address" id={board} label={shortAddress(board)} />
          </dd>
          <dt>CRISP program</dt>
          <dd>
            <ExplorerLink chain="l1" kind="address" id={poll.program} label={shortAddress(poll.program)} />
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
