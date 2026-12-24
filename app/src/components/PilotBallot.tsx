import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { CheckCircle } from '@phosphor-icons/react'
import type { Address } from 'viem'
import { castInput, castReceipt, type CastKind, type CastReceipt, type CastStep, type Voter } from '../lib/castInput'
import { ballotBlocker } from '../lib/circuits'
import { errorMessage, formatDate, OPTION_COLORS } from '../lib/format'
import type { Phase } from '../lib/phase'
import { pilotPollKey, type PilotPoll } from '../lib/pilot'
import { randomRegistrant } from '../lib/vote'
import { Confirmation, TxHash } from './InputReceipt'
import { Notice, StepRow } from './PollBits'

/** What the kind of poll says about its ballots. */
export type BallotTexts = {
  /** That this voter may vote. */
  eligible: string
  /** The steps of `castInput` that this kind of poll shows. */
  steps: Partial<Record<CastStep, string>>
  mask: string
  maskOwn: string
}

function Progress({ texts, kind, step }: { texts: BallotTexts; kind: CastKind; step: CastStep }) {
  const steps = (Object.entries(texts.steps) as [CastStep, string][]).filter(([s]) => kind === 'vote' || s !== 'signing')
  // A step this kind of poll does not show is part of the one shown before it.
  const current = Math.max(
    steps.findIndex(([s]) => s === step),
    step === 'signing' ? steps.findIndex(([s]) => s === 'encrypting') : 0,
  )
  return (
    <div className="steps">
      {steps.map(([s, label], i) => (
        <StepRow key={s} index={i + 1} label={label} state={i < current ? 'done' : i === current ? 'active' : 'todo'} />
      ))}
    </div>
  )
}

export function CastNotice({ kind, receipt }: { kind: CastKind; receipt: CastReceipt }) {
  return (
    <Notice tone={receipt.head === 'dropped' ? 'error' : 'success'}>
      {kind === 'vote' ? 'Ballot' : 'Mask'} sent {formatDate(Math.floor(receipt.at / 1000))}.
      <TxHash hash={receipt.txHash} /> <Confirmation head={receipt.head} />
    </Notice>
  )
}

/** Votes and masks of one voter in a pilot's poll. Mounted per poll and per slot, so nothing carries over when either changes. */
export function PilotBallot({
  poll,
  phase,
  options,
  labelsProblem,
  slot,
  voters,
  voter,
  texts,
}: {
  poll: PilotPoll
  phase: Phase
  options: string[]
  labelsProblem?: string
  /** The voter's own slot. */
  slot: Address
  /** Every slot of the poll: a mask can go on any. */
  voters: Address[]
  voter: Voter
  texts: BallotTexts
}) {
  const queryClient = useQueryClient()
  const [choice, setChoice] = useState<number>()
  const [running, setRunning] = useState<{ kind: CastKind; step: CastStep }>()
  const [error, setError] = useState<{ kind: CastKind; message: string }>()
  const [vote, setVote] = useState(() => castReceipt.get('vote', poll.e3Id, slot))
  const [mask, setMask] = useState(() => castReceipt.get('mask', poll.e3Id, slot))
  const [changing, setChanging] = useState(false)

  const open = phase === 'open'
  const blocked = ballotBlocker(poll.paramSet)?.message ?? labelsProblem

  async function submit(kind: CastKind, target: Address, option?: number) {
    setError(undefined)
    setRunning({ kind, step: 'connecting' })
    try {
      const receipt = await castInput({ poll, voter, slot: target, option, onStep: (step) => setRunning({ kind, step }) })
      castReceipt.set(kind, poll.e3Id, slot, receipt)
      if (kind === 'mask') setMask(receipt)
      else {
        setVote(receipt)
        setChanging(false)
        setChoice(undefined)
      }
      await queryClient.invalidateQueries({ queryKey: pilotPollKey(poll.path, poll.id) })
    } catch (e) {
      console.error(`Sending the ${kind} failed`, e)
      setError({ kind, message: errorMessage(e) })
    } finally {
      setRunning(undefined)
    }
  }

  // Over: only what this browser sent is left to show.
  if (phase !== 'open' && phase !== 'preparing' && phase !== 'scheduled') return vote ? <CastNotice kind="vote" receipt={vote} /> : null

  const busy = running !== undefined
  return (
    <>
      <span className="badge open" style={{ alignSelf: 'flex-start' }}>
        <CheckCircle size={12} weight="bold" /> {texts.eligible}
      </span>
      {vote && !changing && running?.kind !== 'vote' ? (
        <div className="stack" style={{ gap: 10 }}>
          <CastNotice kind="vote" receipt={vote} />
          {error?.kind === 'vote' && <Notice tone="error">{error.message}</Notice>}
          {open && (
            <button className="link-btn muted small" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => setChanging(true)}>
              Vote again (the latest ballot counts)
            </button>
          )}
        </div>
      ) : (
        <div className="stack" style={{ gap: 8 }}>
          {options.map((option, i) => (
            <button key={i} className={`choice ${choice === i ? 'selected' : ''}`} disabled={!open || busy || Boolean(blocked)} onClick={() => setChoice(i)}>
              <span className="radio" />
              <span className="swatch" style={{ background: OPTION_COLORS[i % OPTION_COLORS.length] }} />
              {option}
            </button>
          ))}
          {phase === 'preparing' && <Notice>Waiting for the committee key. Voting opens once it is ready.</Notice>}
          {phase === 'scheduled' && <Notice>Voting opens {formatDate(poll.opensAt)}.</Notice>}
          {open && blocked && <Notice tone="warning">{blocked}</Notice>}
          {running?.kind === 'vote' && <Progress texts={texts} kind="vote" step={running.step} />}
          {error?.kind === 'vote' && <Notice tone="error">{error.message}</Notice>}
          <button className="btn brand block" style={{ marginTop: 4 }} disabled={choice === undefined || !open || busy || Boolean(blocked)} onClick={() => submit('vote', slot, choice)}>
            {running?.kind === 'vote' ? 'Casting ballot…' : 'Cast encrypted vote'}
          </button>
          {changing && !busy && (
            <button className="btn ghost sm" onClick={() => setChanging(false)}>
              Keep my current ballot
            </button>
          )}
        </div>
      )}
      {open && (
        <details className="fold" style={{ marginTop: 0 }}>
          <summary>Add a mask (optional)</summary>
          <div className="stack" style={{ gap: 10 }}>
            <p className="muted small">{texts.mask}</p>
            {mask && running?.kind !== 'mask' && <CastNotice kind="mask" receipt={mask} />}
            {running?.kind === 'mask' && <Progress texts={texts} kind="mask" step={running.step} />}
            {error?.kind === 'mask' && <Notice tone="error">{error.message}</Notice>}
            <div className="row">
              <button className="btn secondary sm" disabled={busy || Boolean(blocked)} onClick={() => submit('mask', randomRegistrant(voters))}>
                Mask a random voter
              </button>
              <button className="btn secondary sm" disabled={busy || Boolean(blocked)} onClick={() => submit('mask', slot)}>
                {texts.maskOwn}
              </button>
            </div>
          </div>
        </details>
      )}
    </>
  )
}
