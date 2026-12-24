import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { CheckCircle } from '@phosphor-icons/react'
import type { Address } from 'viem'
import { useAccount, useSignTypedData } from 'wagmi'
import { CHAIN } from '../config'
import { ciphertexts } from '../lib/ciphertexts'
import { ballotBlocker } from '../lib/circuits'
import { errorMessage, formatDate, OPTION_COLORS, shortAddress } from '../lib/format'
import { useVoterList, type MembersPoll, type VoterList } from '../lib/members'
import { memberReceipt, submitMemberInput, warmUpListVoting, type MemberReceipt, type MemberStep } from '../lib/membersVote'
import type { Phase } from '../lib/phase'
import { randomRegistrant } from '../lib/vote'
import { ConnectButton } from './ConnectButton'
import { Confirmation, TxHash } from './InputReceipt'
import { Notice, StepRow } from './PollBits'

type Kind = 'vote' | 'mask'

const STEPS: { step: MemberStep; label: string }[] = [
  { step: 'connecting', label: 'Connect to Aztec' },
  { step: 'encrypting', label: 'Encrypt to the committee key' },
  { step: 'signing', label: 'Sign the encrypted ballot in your wallet' },
  { step: 'proving', label: 'Prove it in your browser' },
  { step: 'staging', label: 'Sign the request to store it, and store it' },
  { step: 'sending', label: 'Send it to Aztec (about a minute, keep this tab open)' },
  { step: 'confirming', label: 'Check it on Aztec' },
]

function Progress({ kind, step }: { kind: Kind; step: MemberStep }) {
  const steps = STEPS.filter((s) => kind === 'vote' || s.step !== 'signing')
  const current = steps.findIndex((s) => s.step === step)
  return (
    <div className="steps">
      {steps.map((s, i) => (
        <StepRow key={s.step} index={i + 1} label={s.label} state={i < current ? 'done' : i === current ? 'active' : 'todo'} />
      ))}
    </div>
  )
}

function Receipt({ kind, receipt }: { kind: Kind; receipt: MemberReceipt }) {
  return (
    <Notice tone={receipt.head === 'dropped' ? 'error' : 'success'}>
      {kind === 'vote' ? 'Ballot' : 'Mask'} sent {formatDate(Math.floor(receipt.at / 1000))}.
      <TxHash hash={receipt.txHash} /> <Confirmation head={receipt.head} />
    </Notice>
  )
}

/** Votes with the connected wallet. Mounted per poll and per wallet, so nothing carries over when either changes. */
function Ballot({ poll, list, phase, options, wallet, labelsProblem }: { poll: MembersPoll; list: VoterList; phase: Phase; options: string[]; wallet: Address; labelsProblem?: string }) {
  const { signTypedDataAsync } = useSignTypedData()
  const queryClient = useQueryClient()
  const [choice, setChoice] = useState<number>()
  const [running, setRunning] = useState<{ kind: Kind; step: MemberStep }>()
  const [error, setError] = useState<{ kind: Kind; message: string }>()
  const [vote, setVote] = useState(() => memberReceipt.get('vote', poll.e3Id, wallet))
  const [mask, setMask] = useState(() => memberReceipt.get('mask', poll.e3Id, wallet))
  const [changing, setChanging] = useState(false)

  const listed = list.members.some((member) => member.toLowerCase() === wallet.toLowerCase())
  const open = phase === 'open'
  const blocked = ballotBlocker(poll.paramSet)?.message ?? labelsProblem

  async function submit(kind: Kind, slot: Address, option?: number) {
    setError(undefined)
    setRunning({ kind, step: 'connecting' })
    try {
      const receipt = await submitMemberInput({
        poll,
        census: list,
        wallet,
        slot,
        option,
        sign: (typedData) => signTypedDataAsync({ account: wallet, ...typedData }),
        onStep: (step) => setRunning({ kind, step }),
      })
      memberReceipt.set(kind, poll.e3Id, wallet, receipt)
      if (kind === 'mask') setMask(receipt)
      else {
        setVote(receipt)
        setChanging(false)
        setChoice(undefined)
      }
      await queryClient.invalidateQueries({ queryKey: ['members-poll', poll.id.toString()] })
    } catch (e) {
      console.error(`Sending the ${kind} failed`, e)
      setError({ kind, message: errorMessage(e) })
    } finally {
      setRunning(undefined)
    }
  }

  // Over: only what this browser sent is left to show.
  if (phase !== 'open' && phase !== 'preparing' && phase !== 'scheduled') return vote ? <Receipt kind="vote" receipt={vote} /> : null
  if (!listed)
    return (
      <Notice tone="warning">
        {shortAddress(wallet)} is not on this poll's voter list, so it cannot vote. If you run or stake in a Session node, connect the wallet you did that with.
      </Notice>
    )

  const busy = running !== undefined
  return (
    <>
      <span className="badge open" style={{ alignSelf: 'flex-start' }}>
        <CheckCircle size={12} weight="bold" /> On the voter list
      </span>
      {vote && !changing && running?.kind !== 'vote' ? (
        <div className="stack" style={{ gap: 10 }}>
          <Receipt kind="vote" receipt={vote} />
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
          {running?.kind === 'vote' && <Progress kind="vote" step={running.step} />}
          {error?.kind === 'vote' && <Notice tone="error">{error.message}</Notice>}
          <button className="btn brand block" style={{ marginTop: 4 }} disabled={choice === undefined || !open || busy || Boolean(blocked)} onClick={() => submit('vote', wallet, choice)}>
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
            <p className="muted small">
              A mask is an empty encrypted ballot on a listed address. It changes nobody's choice and looks the same as a vote on Aztec, so a ballot on an address does not prove its owner voted. Only the
              CRISP server can see that a mask on another address came from you.
            </p>
            {mask && running?.kind !== 'mask' && <Receipt kind="mask" receipt={mask} />}
            {running?.kind === 'mask' && <Progress kind="mask" step={running.step} />}
            {error?.kind === 'mask' && <Notice tone="error">{error.message}</Notice>}
            <div className="row">
              <button className="btn secondary sm" disabled={busy || Boolean(blocked)} onClick={() => submit('mask', randomRegistrant(list.members))}>
                Mask a random voter
              </button>
              <button className="btn secondary sm" disabled={busy || Boolean(blocked)} onClick={() => submit('mask', wallet)}>
                Mask my own address
              </button>
            </div>
          </div>
        </details>
      )}
    </>
  )
}

export function MembersVotePanel({ poll, phase, options, labelsProblem }: { poll: MembersPoll; phase: Phase; options: string[]; labelsProblem?: string }) {
  const { address, chainId } = useAccount()
  const list = useVoterList(poll)
  const accepting = phase === 'open' || phase === 'preparing' || phase === 'scheduled'
  useEffect(() => {
    if (accepting && !ballotBlocker(poll.paramSet)) void warmUpListVoting(poll.paramSet).catch((e) => console.warn('Preparing to vote failed', e))
  }, [accepting, poll.paramSet])
  // A closed poll takes no more inputs: nothing kept in this browser can extend a ballot any more.
  useEffect(() => {
    if (!accepting) void ciphertexts.clear(poll.e3Id)
  }, [accepting, poll.e3Id])

  return (
    <div className="stack" style={{ gap: 16 }}>
      <h2 style={{ fontSize: 20 }}>{accepting ? 'Vote' : 'Voting closed'}</h2>
      {accepting && (
        <Notice tone="warning">
          Your choice is secret. Your address is not: anyone can see which addresses on the list have a ballot or a mask.
        </Notice>
      )}
      {address && chainId === CHAIN.id ? (
        list.data ? (
          <Ballot key={address} poll={poll} list={list.data} phase={phase} options={options} wallet={address} labelsProblem={labelsProblem} />
        ) : list.error ? (
          <Notice tone="error">The voter list could not be loaded and checked, so ballots are not made for this poll: {errorMessage(list.error)}</Notice>
        ) : (
          <p className="muted">Checking the voter list…</p>
        )
      ) : (
        accepting && (
          <>
            <p className="muted">
              {address ? `Your wallet signs the ballot for ${CHAIN.name}.` : 'Connect the wallet that is on the voter list. Voting takes two signatures and no gas.'}
            </p>
            <div>
              <ConnectButton />
            </div>
          </>
        )
      )}
    </div>
  )
}
