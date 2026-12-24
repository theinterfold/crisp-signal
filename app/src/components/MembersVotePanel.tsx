import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle } from '@phosphor-icons/react'
import type { SubmissionStage } from '@crisp-e3/sdk'
import type { Address, Hex } from 'viem'
import { useAccount, useSignTypedData, useWriteContract } from 'wagmi'
import { CHAIN } from '../config'
import { crispProgramAbi } from '../lib/abi'
import { ballotBlocker, ensureCircuits } from '../lib/circuits'
import { errorMessage, formatDate, OPTION_COLORS, shortAddress } from '../lib/format'
import { membersClient, useVoterList, type MembersPoll, type VoterList } from '../lib/members'
import { memberInputStatus, memberReceipt, submitMemberInput, type MemberReceipt, type MemberStep } from '../lib/membersVote'
import type { Phase } from '../lib/phase'
import { randomRegistrant } from '../lib/vote'
import { ConnectButton } from './ConnectButton'
import { Notice, StepRow } from './PollBits'

type Kind = 'vote' | 'mask'

const STEPS: { step: MemberStep; label: string }[] = [
  { step: 'encrypting', label: 'Encrypt to the committee key' },
  { step: 'signing', label: 'Sign the encrypted ballot in your wallet' },
  { step: 'proving', label: 'Prove it in your browser' },
  { step: 'sending', label: 'Hand it to the CRISP server' },
  { step: 'confirming', label: 'Commit it on Ethereum' },
]

const STAGE_TEXT: Record<SubmissionStage, string> = {
  awaiting_commitment: 'Waiting to be committed on Ethereum.',
  selection_pending: 'Committed on Ethereum. Checking its place in the poll.',
  availability_pending: 'Committed on Ethereum. Its encrypted data is being published, which can take an hour.',
  counted: 'Committed and published: it will be counted.',
  excluded: 'Another ballot or mask reached this address first, so this one does not count.',
  failed: 'It could not be committed, so it does not count.',
}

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

const useInputStatus = (poll: MembersPoll, receipt: MemberReceipt | undefined) =>
  useQuery({
    queryKey: ['member-input', receipt?.jobId],
    queryFn: () => memberInputStatus(poll, receipt!),
    enabled: receipt !== undefined,
    refetchInterval: (query) => (['counted', 'failed'].includes(query.state.data?.stage ?? '') ? false : 20_000),
  })

/** Sends a commitment the server left to the voter's wallet. */
function useCommit(poll: MembersPoll) {
  const { address } = useAccount()
  const { writeContractAsync } = useWriteContract()
  return async (payload: Hex) => {
    const hash = await writeContractAsync({ account: address, chainId: CHAIN.id, address: poll.program, abi: crispProgramAbi, functionName: 'publishInput', args: [poll.e3Id, payload] })
    const { status } = await membersClient.waitForTransactionReceipt({ hash })
    if (status !== 'success') throw new Error('The transaction that commits the ballot reverted.')
  }
}

function Receipt({ kind, poll, receipt }: { kind: Kind; poll: MembersPoll; receipt: MemberReceipt }) {
  const status = useInputStatus(poll, receipt)
  const commit = useCommit(poll)
  const finish = useMutation({ mutationFn: commit, onSettled: () => status.refetch() })
  const stage = status.data?.stage
  const lost = stage === 'excluded' || stage === 'failed'
  return (
    <Notice tone={lost ? 'error' : 'success'}>
      {kind === 'vote' ? 'Ballot' : 'Mask'} sent {formatDate(Math.floor(receipt.at / 1000))}. {stage ? STAGE_TEXT[stage] : 'Checking where it stands…'}
      {lost && status.data?.retryOffered && ' Send it again.'}
      {status.data?.commitment && !finish.isSuccess && (
        <div>
          <button type="button" className="link-btn" disabled={finish.isPending} onClick={() => finish.mutate(status.data!.commitment!)}>
            {finish.isPending ? 'Confirm in your wallet…' : 'Send it from your wallet (costs gas)'}
          </button>
          {finish.error && <div>{errorMessage(finish.error)}</div>}
        </div>
      )}
    </Notice>
  )
}

/** Votes with the connected wallet. Mounted per poll and per wallet, so nothing carries over when either changes. */
function Ballot({ poll, list, phase, options, wallet, labelsProblem }: { poll: MembersPoll; list: VoterList; phase: Phase; options: string[]; wallet: Address; labelsProblem?: string }) {
  const { signTypedDataAsync } = useSignTypedData()
  const commit = useCommit(poll)
  const queryClient = useQueryClient()
  const [choice, setChoice] = useState<number>()
  const [running, setRunning] = useState<{ kind: Kind; step: MemberStep }>()
  const [error, setError] = useState<{ kind: Kind; message: string }>()
  const [vote, setVote] = useState(() => memberReceipt.get('vote', poll.e3Id, wallet))
  const [mask, setMask] = useState(() => memberReceipt.get('mask', poll.e3Id, wallet))
  const [changing, setChanging] = useState(false)
  // A ballot names the one it replaces, so one sent before the server has placed that would compete with it and be dropped.
  const voteStage = useInputStatus(poll, vote).data?.stage
  const replaceable = voteStage !== undefined && voteStage !== 'awaiting_commitment' && voteStage !== 'selection_pending'

  const listed = list.members.some((member) => member.toLowerCase() === wallet.toLowerCase())
  const open = phase === 'open' && poll.postedRoot !== 0n
  const blocked = ballotBlocker(poll.paramSet)?.message ?? labelsProblem

  async function submit(kind: Kind, slot: Address, option?: number) {
    setError(undefined)
    setRunning({ kind, step: 'encrypting' })
    try {
      await submitMemberInput({
        poll,
        list,
        slot,
        option,
        sign: (ballot) => signTypedDataAsync({ account: wallet, ...ballot }),
        commit,
        onAccepted: (receipt) => {
          memberReceipt.set(kind, poll.e3Id, wallet, receipt)
          if (kind === 'mask') setMask(receipt)
          else {
            setVote(receipt)
            setChanging(false)
            setChoice(undefined)
          }
        },
        onStep: (step) => setRunning({ kind, step }),
      })
      await queryClient.invalidateQueries({ queryKey: ['members-poll', poll.id.toString()] })
    } catch (e) {
      console.error(`Sending the ${kind} failed`, e)
      setError({ kind, message: errorMessage(e) })
    } finally {
      setRunning(undefined)
    }
  }

  // Over: only what this browser sent is left to show.
  if (phase !== 'open' && phase !== 'preparing' && phase !== 'scheduled') return vote ? <Receipt kind="vote" poll={poll} receipt={vote} /> : null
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
          <Receipt kind="vote" poll={poll} receipt={vote} />
          {error?.kind === 'vote' && <Notice tone="error">{error.message}</Notice>}
          {open && replaceable && (
            <button className="link-btn muted small" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={() => setChanging(true)}>
              Vote again (the latest ballot counts)
            </button>
          )}
          {open && voteStage && !replaceable && <p className="muted small">You can change your vote in a moment, once this ballot has its place in the poll.</p>}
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
          {phase === 'open' && !open && <Notice>Waiting for the CRISP server to post the voter list.</Notice>}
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
              A mask is an empty encrypted ballot on a listed address. It changes nobody's choice and looks the same as a vote, so a ballot on an address does not prove its owner voted. The masked voter's
              next ballot has to wait until the mask has its place in the poll: avoid it near the close.
            </p>
            {mask && running?.kind !== 'mask' && <Receipt kind="mask" poll={poll} receipt={mask} />}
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
    // In the background, so the first ballot does not wait for the circuits.
    if (accepting && !ballotBlocker(poll.paramSet)) void ensureCircuits(poll.paramSet).catch((e) => console.warn('Loading the circuits failed', e))
  }, [accepting, poll.paramSet])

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
              {address ? `Your wallet signs the ballot for ${CHAIN.name}.` : 'Connect the wallet that is on the voter list. Voting takes a signature; you normally pay no gas.'}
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
