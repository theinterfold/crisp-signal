import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Address } from 'viem'
import { Link } from 'react-router-dom'
import { CheckCircle } from '@phosphor-icons/react'
import type { ProofStage } from '@crisp-e3/sdk'
import { invalidateLogs, registeredSlots, slotKeys } from '../lib/aztec'
import { exportSecrets, importSecrets, restoreConflicts, type RestoreSummary } from '../lib/backup'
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
        ? 'Another input (for example a mask) has been added to the slot after it, and it still counts'
        : head === 'dropped'
          ? 'Aztec shows it, but it does not extend the slot\'s latest usable input, so the tally will ignore it: cast again'
          : head === 'unseen'
            ? 'Aztec has not shown it yet'
            : undefined
  return <span className="muted small">{shown ? `${shown}; c` : 'C'}onfirmed once proven.</span>
}

/** The Aztec transaction that added this browser's slot to the census, read from the contract's public logs. */
function RegistrationTxs({ poll, index }: { poll: Poll; index: number }) {
  const aztecTx = poll.aztec?.txs.members[index]
  if (!aztecTx) return null
  return (
    <p className="muted small" style={{ marginBottom: 0 }}>
      Registered · Aztec tx <ExplorerLink chain="aztec" kind="tx" id={aztecTx} />
    </p>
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
const registration = (registered: boolean | undefined) =>
  registered === undefined ? 'could not be checked' : registered ? 'is registered in this poll' : 'is not registered in this poll'

/** The question asked when a backup holds another slot key than this browser for a poll: what the census says of each is what tells them apart. */
function conflictQuestion(e3Id: string, existing?: boolean, backup?: boolean) {
  return `Poll ${e3Id}: this browser already holds a different slot key.\n\nThe key in this browser ${registration(existing)}.\nThe key in the backup ${registration(backup)}.\n\nOK replaces this browser's key with the backup's (the replaced key is erased). Cancel keeps this browser's key.`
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

const RANDOM_MASK_WARNING =
  "Mask a random voter?\n\nIt covers them, but their next ballot (their first, or a change of vote) must build on your mask. Until the CRISP server can serve it, or Aztec has proven its epoch (one to two hours), they may be unable to vote. Avoid this near the close of voting."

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
      const replace = new Set<string>()
      for (const { e3Id, existing, backup } of restoreConflicts(text)) {
        const [inBrowser, inBackup] = (await registeredSlots(BigInt(e3Id), [slotKeys.address(existing), slotKeys.address(backup)])) ?? []
        if (window.confirm(conflictQuestion(e3Id, inBrowser, inBackup))) replace.add(e3Id)
      }
      const summary = importSecrets(text, localStorage, replace)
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

  return (
    <div className="stack">
      <div>
        <div className="spread" style={{ marginBottom: 10 }}>
          <span className="label">1 · Prove you are eligible</span>
          {isRegistered && (
            <span className="badge open">
              <CheckCircle size={12} weight="bold" /> Verified
            </span>
          )}
        </div>
        {isRegistered && <RegistrationTxs poll={poll} index={members.findIndex((member) => member.toLowerCase() === slot!.toLowerCase())} />}
        {!poll.aztec && <Notice tone="warning">The Aztec node could not be read, so registrations cannot be checked right now.</Notice>}
        {poll.aztec && !isRegistered &&
          (closed ? (
            <p className="muted small">Voting has closed.</p>
          ) : blocker ? (
            <BlockerNotice blocker={blocker} />
          ) : (
            <>
              <p className="muted small" style={{ marginBottom: 12 }}>
                Scan with the ZKPassport app and tap your passport or ID card on your phone. The proof establishes that
                you meet the rules and that this document has not registered for this poll before. It is bound to an Aztec
                account this browser creates for you. No Ethereum wallet is needed.{' '}
                <Link to="/faq">Learn how your information is handled</Link>
              </p>
              <PassportStep poll={poll} title={title} onRegistered={() => refresh((n) => n + 1)} />
              <p className="muted small" style={{ marginTop: 12, marginBottom: 0 }}>
                Registered on another computer?{' '}
                <button className="link-btn" onClick={() => restoreInput.current?.click()}>
                  Restore your backup
                </button>
              </p>
            </>
          ))}
      </div>

      <hr className="divider" style={{ margin: '4px 0' }} />

      <div>
        <span className="label">2 · Cast your secret ballot</span>
        {voteReceipt && !changing && running?.kind !== 'vote' ? (
          <div className="stack" style={{ marginTop: 12, gap: 10 }}>
            <Notice tone="success">
              Ballot cast {formatDate(Math.floor(voteReceipt.at / 1000))}. Your vote is secret. Not even an
              individual member of the committee can decrypt it. Only the final tally is decrypted.
              <TxHash hash={voteReceipt.txHash} /> <Confirmation head={voteReceipt.head} />
            </Notice>
            {phase === 'open' && (
              <button className="link-btn" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => setChanging(true)}>
                Change my vote — your latest ballot is the one counted
              </button>
            )}
          </div>
        ) : (
          <div className="stack" style={{ marginTop: 12, gap: 8 }}>
            {options.map((option, i) => (
              <button
                key={i}
                className={`choice ${choice === i ? 'selected' : ''}`}
                disabled={!isRegistered || phase !== 'open' || busy || Boolean(castBlocker)}
                onClick={() => setChoice(i)}
              >
                <span className="radio" />
                <span className="swatch" style={{ background: OPTION_COLORS[i % OPTION_COLORS.length] }} />
                {option}
              </button>
            ))}
            {phase === 'preparing' && <Notice>The committee is still generating this poll's key, or the keeper has not yet relayed it to Aztec. Voting opens once it is there.</Notice>}
            {phase === 'scheduled' && <Notice>Voting opens {formatDate(poll.opensAt)}.</Notice>}
            {phase === 'open' && !isRegistered && !castBlocker && <Notice>Verify your ID first; then choose an option.</Notice>}
            {phase === 'open' && isRegistered && castBlocker && <BlockerNotice blocker={castBlocker} />}
            {running?.kind === 'vote' && <Progress kind="vote" progress={running.progress} />}
            {error?.kind === 'vote' && <Notice tone="error">{error.message}</Notice>}
            <button
              className="btn brand block"
              disabled={choice === undefined || !isRegistered || phase !== 'open' || busy || Boolean(castBlocker)}
              onClick={vote}
            >
              {running?.kind === 'vote' ? 'Casting ballot…' : 'Encrypt and cast vote'}
            </button>
            {changing && !busy && (
              <button className="btn ghost sm" onClick={() => setChanging(false)}>
                Keep my current ballot
              </button>
            )}
          </div>
        )}
      </div>

      {phase === 'open' && (
        <>
          <hr className="divider" style={{ margin: '4px 0' }} />
          <div className="stack" style={{ gap: 10 }}>
            <span className="label">Optional · Add a mask</span>
            <p className="muted small">
              A mask is an empty encrypted ballot added to a verified voter's slot. Only verified voters can add one, and each voter's
              ballots and masks together are capped per poll. It never changes anyone's choice, but
              on Aztec it looks exactly like a vote or a re-vote, so nobody can reliably prove from the chain how a
              voter ultimately voted. Masking a random voter gives them cover; masking your own slot covers your own activity.
            </p>
            <p className="muted small">
              <strong>Masking a random voter can delay them:</strong> their next ballot has to build on your mask, so it waits until the
              mask's bytes can be fetched (from the CRISP server, or, if it cannot serve them yet, until Aztec has proven the epoch: one to
              two hours). Do not use it near the close of voting. Masking your own slot never delays anyone.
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
        </>
      )}

      <p className="muted small">
        {slotKey && (
          <>
            Your slot key lives in this browser only; clearing its storage forfeits this registration.{' '}
            <button className="link-btn" onClick={() => download('crisp-signal-keys.json', exportSecrets())}>
              Download a backup
            </button>{' '}
            and keep the file secret: anyone who has it can cast ballots as you. It also records the staging passes each key has used, so a restore does not reuse them.{' '}
          </>
        )}
        <button className="link-btn" onClick={() => restoreInput.current?.click()}>
          Restore from backup
        </button>
        <input ref={restoreInput} type="file" accept="application/json" hidden tabIndex={-1} onChange={restore} />
        {restored && <span> {restored}</span>}
      </p>
    </div>
  )
}
