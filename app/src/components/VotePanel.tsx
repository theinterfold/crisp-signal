import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Address } from 'viem'
import { Link } from 'react-router-dom'
import { CheckCircle } from '@phosphor-icons/react'
import type { ProofStage } from '@crisp-e3/sdk'
import { invalidateLogs, registeredSlots, slotKeys } from '../lib/aztec'
import { exportSecrets, restoreBackup, type RestoreSummary } from '../lib/backup'
import { ballotBlocker, type BallotBlocker } from '../lib/circuits'
import { ciphertexts } from '../lib/ciphertexts'
import { errorMessage, formatDate, OPTION_COLORS } from '../lib/format'
import type { Phase } from '../lib/phase'
import type { Poll } from '../lib/polls'
import { inputReceipt, randomRegistrant, submitBallot, type BallotKind, type HeadStatus, type InputKind, type VoteProgress, type VoteStep } from '../lib/vote'
import { ExplorerLink } from './ExplorerLink'
import { PassportStep } from './PassportStep'
import { Notice, StepRow } from './PollBits'

/** What each proof the browser makes is for (`ProofStage` of `@crisp-e3/sdk`; the contract verifies the first two, no fold). */
const PROOF_STAGE_LABEL: Record<ProofStage, string> = {
  encryption: 'encryption',
  ballot: 'ballot rules',
  fold: 'fold',
}

const STEPS: Record<InputKind, { step: VoteStep; label: string }[]> = {
  vote: [
    { step: 'connecting', label: 'Connect to Aztec' },
    { step: 'encrypting', label: 'Encrypt to the committee key and sign' },
    { step: 'proving', label: 'Prove the ballot in your browser' },
    { step: 'pass', label: 'Prove you are a registered voter, anonymously' },
    { step: 'staging', label: 'Have the CRISP server store it' },
    { step: 'sending', label: 'Cast on Aztec' },
  ],
  mask: [
    { step: 'connecting', label: 'Connect to Aztec' },
    { step: 'encrypting', label: 'Encrypt an empty ballot' },
    { step: 'proving', label: 'Prove it in your browser' },
    { step: 'pass', label: 'Prove you are a registered voter, anonymously' },
    { step: 'staging', label: 'Have the CRISP server store it' },
    { step: 'sending', label: 'Cast on Aztec' },
  ],
}

type MaskTarget = 'random' | 'self'

function Progress({ kind, progress }: { kind: InputKind; progress: VoteProgress }) {
  const steps = STEPS[kind]
  const current = steps.findIndex((s) => s.step === progress.step)
  return (
    <div className="steps" style={{ marginTop: 4 }}>
      {steps.map((s, i) => (
        <StepRow
          key={s.step}
          index={i + 1}
          label={s.label}
          state={i < current ? 'done' : i === current ? 'active' : 'todo'}
          detail={
            i === current
              ? progress.proofTotal
                ? `${progress.detail} (${(progress.proofIndex ?? 0) + 1}/${progress.proofTotal}: ${PROOF_STAGE_LABEL[progress.proofStage!]})`
                : progress.detail
              : undefined
          }
        />
      ))}
    </div>
  )
}

/** An Aztec transaction of this voter's, linked to the explorer. */
function TxHash({ hash }: { hash: string }) {
  return (
    <>
      {' '}
      Aztec tx <ExplorerLink chain="aztec" kind="tx" id={hash} />
    </>
  )
}

/** What Aztec showed of the input once it was sent. Either way it counts only once the epoch is proven and the tally is. */
function Confirmation({ head }: { head: HeadStatus | undefined }) {
  const shown =
    head === 'head'
      ? "Aztec shows it as the slot's latest input"
      : head === 'superseded'
        ? 'A later input (for example a mask) follows it, and it still counts'
        : head === 'dropped'
          ? "Aztec shows it, but it does not extend the slot's latest usable input, so the tally will ignore it: cast again"
          : head === 'unseen'
            ? 'Aztec does not show it yet'
            : undefined
  return <span className="muted small">{shown ? `${shown}; c` : 'C'}onfirmed once proven.</span>
}

/** The Aztec transaction that added this browser's slot to the census, read from the contract's public logs. */
function RegistrationTxs({ poll, index }: { poll: Poll; index: number }) {
  const aztecTx = poll.aztec?.txs.members[index]
  if (!aztecTx) return null
  return (
    <span className="meta">
      Aztec tx <ExplorerLink chain="aztec" kind="tx" id={aztecTx} />
    </span>
  )
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  URL.revokeObjectURL(url)
}

const polls = (ids: string[]) => `${ids.length === 1 ? 'poll' : 'polls'} ${ids.join(', ')}`
const registration = (registered: boolean | undefined) => (registered === undefined ? 'could not be checked' : registered ? 'is registered in this poll' : 'is not registered in this poll')

/** The question asked when a backup holds another slot key than this browser for a poll: what the census says of each is what tells them apart. */
function conflictQuestion(e3Id: string, existing?: boolean, backup?: boolean) {
  return `Replace this browser's slot key for poll ${e3Id} with the one in the backup?\n\nThe key now in this browser is kept as a replaced copy (in this browser and in backups you download), and a copy of everything this browser holds is downloaded.\n\nThe key in this browser ${registration(existing)}.\nThe key in the backup ${registration(backup)}.\n\nOK replaces it. Cancel keeps this browser's key.`
}

/** Asked on top when the replacement would drop a registration for a key the census does not know. */
function registeredKeyWarning(e3Id: string) {
  return `Poll ${e3Id}: the key in this browser IS registered and the backup's key is NOT.\n\nReplacing it means this browser can no longer vote in this poll with that registration. A copy of the old key is kept in this browser and downloaded.\n\nReplace it anyway?`
}

/** What a restore did, and for each poll it brought a key for, whether that key is in the poll's census. */
function restoreMessage(summary: RestoreSummary, registered: Map<string, boolean | undefined>) {
  const brought = [...summary.restored, ...summary.replaced]
  const parts: string[] = []
  if (brought.length) parts.push(`Restored the slot key of ${polls(brought)}.`)
  const inCensus = brought.filter((id) => registered.get(id) === true)
  const notYet = brought.filter((id) => registered.get(id) === false)
  if (inCensus.length) parts.push(`Registered in ${polls(inCensus)}.`)
  if (notYet.length) parts.push(`No registration found yet in ${polls(notYet)}.`)
  if (summary.conflicts.length) parts.push(`Kept this browser's key for ${polls(summary.conflicts)}.`)
  if (summary.stagingCounters) parts.push(`Updated ${summary.stagingCounters} staging counter(s).`)
  return parts.join(' ') || 'Nothing to restore: this browser already holds everything in the file.'
}

/** Why a ballot cannot be made in this browser. */
function BlockerNotice({ blocker }: { blocker: BallotBlocker }) {
  return <Notice tone="warning">{blocker.message}</Notice>
}

const VOTE_STEPS = ['Verify', 'Vote', 'Done'] as const

/** Verify, Vote, Done: three discrete segments in place of explanatory paragraphs. */
export function Stepper({ current }: { current: 0 | 1 | 2 }) {
  return (
    <div className="stepper" role="group" aria-label={`Step ${current + 1} of 3: ${VOTE_STEPS[current]}`}>
      <div className="stepper-labels">
        {VOTE_STEPS.map((step, i) => (
          <span key={step} className={i < current ? 'done' : i === current ? 'current' : ''} aria-current={i === current ? 'step' : undefined}>
            {step}
          </span>
        ))}
      </div>
      <div className="stepper-bars" aria-hidden>
        {VOTE_STEPS.map((step, i) => (
          <span key={step} className={i < current ? 'done' : i === current ? 'current' : ''} />
        ))}
      </div>
    </div>
  )
}

const RANDOM_MASK_WARNING =
  'Mask a random voter?\n\nIt covers them, but their next ballot (their first, or a change of vote) must build on your mask. Until the CRISP server can serve it, or Aztec has proven its epoch (one to two hours), they may be unable to vote. Avoid this near the close of voting.'

export function VotePanel({
  poll,
  phase,
  options,
  title,
  labelsProblem,
}: {
  poll: Poll
  phase: Phase
  options: string[]
  title: string
  /** Why the option labels cannot be relied on (unverified, or not one per option): no ballot, vote or mask, is made until they can. */
  labelsProblem?: string
}) {
  const queryClient = useQueryClient()
  const [choice, setChoice] = useState<number>()
  const [running, setRunning] = useState<{ kind: InputKind; progress: VoteProgress }>()
  const [error, setError] = useState<{ kind: InputKind; message: string }>()
  const [voteReceipt, setVoteReceipt] = useState(() => inputReceipt.get('vote', poll.e3Id))
  const [maskReceipt, setMaskReceipt] = useState(() => inputReceipt.get('mask', poll.e3Id))
  const [changing, setChanging] = useState(false)
  const [restored, setRestored] = useState<string>()
  const [maskOpen, setMaskOpen] = useState(false)
  const restoreInput = useRef<HTMLInputElement>(null)
  // Re-render when a registration lands, so the slot key made for it is read again.
  const [, refresh] = useState(0)

  const slotKey = slotKeys.get(poll.e3Id)
  const slot = slotKey ? slotKeys.address(slotKey) : undefined
  const members = poll.aztec?.members ?? []
  const isRegistered = Boolean(slot) && members.some((member) => member.toLowerCase() === slot!.toLowerCase())

  const busy = running !== undefined
  // Why a ballot of this poll's parameter set cannot be proved in this browser (no circuits, or too little memory for the secure set).
  const blocker = ballotBlocker(poll.paramSet)
  const closed = ['tallying', 'decrypting', 'final', 'failed', 'stalled', 'no-ballots'].includes(phase)
  // What stops a ballot or mask (registration does not depend on the labels).
  const castBlocker: BallotBlocker | undefined = blocker ?? (labelsProblem ? { message: labelsProblem } : undefined)

  // A closed poll takes no more inputs: nothing kept in this browser can extend a slot any more.
  useEffect(() => {
    if (closed) void ciphertexts.clear(poll.e3Id)
  }, [closed, poll.e3Id])

  async function submit(kind: InputKind, target: Address, ballot: BallotKind) {
    setError(undefined)
    setRunning({ kind, progress: { step: 'connecting' } })
    try {
      const { txHash, head } = await submitBallot({
        e3Id: poll.e3Id,
        slot: target,
        numOptions: poll.numOptions,
        ballot,
        // A mask target is picked from this list: the census the passes prove against is never older than it.
        knownMembers: members.length,
        onProgress: (progress) => setRunning({ kind, progress }),
      })
      inputReceipt.set(kind, poll.e3Id, { txHash, slot: target, head })
      await queryClient.invalidateQueries({ queryKey: ['poll', poll.id.toString()] })
      return inputReceipt.get(kind, poll.e3Id)
    } catch (e) {
      console.error(`Casting the ${kind} failed`, e)
      setError({ kind, message: errorMessage(e) })
      return undefined
    } finally {
      setRunning(undefined)
    }
  }

  async function restore(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      setRestored('Checking the backup…')
      invalidateLogs()
      // Never silently replace a key: the voter chooses, shown which of the two the census knows. Cancel (the default) keeps this browser's.
      // Before any key is replaced a copy of what this browser holds is downloaded.
      const summary = await restoreBackup(text, localStorage, {
        decide: async ({ e3Id, existing, backup }) => {
          const [inBrowser, inBackup] = (await registeredSlots(BigInt(e3Id), [slotKeys.address(existing), slotKeys.address(backup)])) ?? []
          return window.confirm(conflictQuestion(e3Id, inBrowser, inBackup)) && (!(inBrowser === true && inBackup === false) || window.confirm(registeredKeyWarning(e3Id)))
        },
        keepCopy: download,
      })
      // A receipt says an input was sent with a key this browser no longer holds.
      for (const id of summary.replaced) inputReceipt.clear(BigInt(id))
      setVoteReceipt(inputReceipt.get('vote', poll.e3Id))
      setMaskReceipt(inputReceipt.get('mask', poll.e3Id))
      // Courtesy only: the census is public, so say whether each key that came back is registered.
      const registered = new Map<string, boolean | undefined>()
      await Promise.all(
        [...summary.restored, ...summary.replaced].map(async (id) => {
          const key = slotKeys.get(BigInt(id))
          registered.set(id, key ? (await registeredSlots(BigInt(id), [slotKeys.address(key)]))?.[0] : undefined)
        }),
      )
      setRestored(restoreMessage(summary, registered))
      // The slot key is read on every render: this shows the restored registration at once.
      refresh((n) => n + 1)
    } catch (e) {
      setRestored(errorMessage(e))
    }
  }

  async function vote() {
    if (choice === undefined || !slot) return
    const receipt = await submit('vote', slot, { kind: 'vote', option: choice })
    if (receipt) {
      setVoteReceipt(receipt)
      setChanging(false)
      setChoice(undefined)
    }
  }

  async function mask(target: MaskTarget) {
    let address: Address
    try {
      if (target === 'self') {
        if (!slot) throw new Error('This browser holds no registered slot for this poll.')
        address = slot
      } else {
        // A mask on another voter's slot makes their next ballot build on yours: say so before it is sent.
        if (!window.confirm(RANDOM_MASK_WARNING)) return
        address = randomRegistrant(members)
      }
    } catch (e) {
      setError({ kind: 'mask', message: errorMessage(e) })
      return
    }
    const receipt = await submit('mask', address, { kind: 'mask' })
    if (receipt) setMaskReceipt(receipt)
  }

  // What the voter has done so far: nothing (verify), registered (vote), or cast a ballot (done).
  const stepNow: 0 | 1 | 2 = voteReceipt ? 2 : isRegistered ? 1 : 0
  const maskActive = running?.kind === 'mask' || error?.kind === 'mask' || Boolean(maskReceipt)

  return (
    <div className="stack" style={{ gap: 20 }}>
      {closed && !voteReceipt ? <h2 style={{ fontSize: 20 }}>Voting closed</h2> : <Stepper current={stepNow} />}

      {isRegistered && (
        <div className="spread">
          <span className="badge open">
            <CheckCircle size={12} weight="bold" /> Verified
          </span>
          <RegistrationTxs poll={poll} index={members.findIndex((member) => member.toLowerCase() === slot!.toLowerCase())} />
        </div>
      )}
      {!poll.aztec && <Notice tone="warning">The Aztec node could not be read, so registrations cannot be checked right now.</Notice>}
      {poll.aztec &&
        !isRegistered &&
        !closed &&
        (blocker ? (
          <BlockerNotice blocker={blocker} />
        ) : (
          <div className="stack" style={{ gap: 12 }}>
            <p className="muted">
              Prove you are eligible with ZKPassport. Your document stays on your phone. <Link to="/faq">Privacy</Link>
            </p>
            <PassportStep poll={poll} title={title} onRegistered={() => refresh((n) => n + 1)} />
            <p className="meta">
              Registered on another computer?{' '}
              <button className="link-btn" onClick={() => restoreInput.current?.click()}>
                Restore your backup
              </button>
            </p>
          </div>
        ))}

      {!(closed && !voteReceipt) && <hr className="divider" style={{ margin: 0 }} />}

      {!(closed && !voteReceipt) && (
        <div>
          {voteReceipt && !changing && running?.kind !== 'vote' ? (
            <div className="stack" style={{ gap: 10 }}>
              <Notice tone="success">
                Ballot cast {formatDate(Math.floor(voteReceipt.at / 1000))}. Encrypted: only the total is revealed.
                <TxHash hash={voteReceipt.txHash} /> <Confirmation head={voteReceipt.head} />
              </Notice>
              {phase === 'open' && (
                <button className="link-btn muted small" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => setChanging(true)}>
                  Change vote (the latest ballot counts)
                </button>
              )}
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {options.map((option, i) => (
                <button key={i} className={`choice ${choice === i ? 'selected' : ''}`} disabled={!isRegistered || phase !== 'open' || busy || Boolean(castBlocker)} onClick={() => setChoice(i)}>
                  <span className="radio" />
                  <span className="swatch" style={{ background: OPTION_COLORS[i % OPTION_COLORS.length] }} />
                  {option}
                </button>
              ))}
              {phase === 'preparing' && <Notice>Waiting for the committee key. Voting opens once it is ready.</Notice>}
              {phase === 'scheduled' && <Notice>Voting opens {formatDate(poll.opensAt)}.</Notice>}
              {phase === 'open' && isRegistered && castBlocker && <BlockerNotice blocker={castBlocker} />}
              {running?.kind === 'vote' && <Progress kind="vote" progress={running.progress} />}
              {error?.kind === 'vote' && <Notice tone="error">{error.message}</Notice>}
              <button className="btn brand block" style={{ marginTop: 4 }} disabled={choice === undefined || !isRegistered || phase !== 'open' || busy || Boolean(castBlocker)} onClick={vote}>
                {running?.kind === 'vote' ? 'Casting ballot…' : 'Cast encrypted vote'}
              </button>
              {changing && !busy && (
                <button className="btn ghost sm" onClick={() => setChanging(false)}>
                  Keep my current ballot
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {phase === 'open' && (
        <details className="fold" style={{ marginTop: 0 }} open={maskOpen || maskActive} onToggle={(e) => setMaskOpen(e.currentTarget.open)}>
          <summary>Add a mask (optional)</summary>
          <div className="stack" style={{ gap: 10 }}>
            <p className="muted small">
              A mask is an empty encrypted ballot on a verified voter's slot. It changes no one's choice, but looks like a vote on Aztec, so nobody can prove how they voted. Masking a random voter can
              delay their next ballot by 1–2 hours: avoid it near the close.
            </p>
            {maskReceipt && running?.kind !== 'mask' && (
              <Notice tone="success">
                Mask submitted {formatDate(Math.floor(maskReceipt.at / 1000))}.
                <TxHash hash={maskReceipt.txHash} /> <Confirmation head={maskReceipt.head} />
              </Notice>
            )}
            {running?.kind === 'mask' && <Progress kind="mask" progress={running.progress} />}
            {error?.kind === 'mask' && <Notice tone="error">{error.message}</Notice>}
            <div className="row">
              <button className="btn secondary sm" disabled={busy || !isRegistered || Boolean(castBlocker) || members.length === 0} onClick={() => mask('random')}>
                Mask a random voter
              </button>
              <button className="btn secondary sm" disabled={busy || !isRegistered || Boolean(castBlocker)} onClick={() => mask('self')}>
                Mask my own slot
              </button>
            </div>
          </div>
        </details>
      )}

      <p className="meta">
        {slotKey && (
          <>
            Your keys live in this browser only: back them up, or clearing its storage forfeits this registration. Keep the backup secret: anyone with the file can cast ballots as you.{' '}
            <button
              className="link-btn"
              title="Also records the staging passes each key has used, so a restore does not reuse them."
              onClick={() => download('crisp-signal-keys.json', exportSecrets())}
            >
              Download backup
            </button>
            {' · '}
          </>
        )}
        <button className="link-btn" onClick={() => restoreInput.current?.click()}>
          Restore from backup
        </button>
        <input ref={restoreInput} type="file" accept="application/json" hidden tabIndex={-1} onChange={restore} />
        {restored && <span style={{ display: 'block', marginTop: 6, color: 'var(--ink)' }}>{restored}</span>}
      </p>
    </div>
  )
}
