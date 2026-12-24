import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Hex } from 'viem'
import { slotKeys } from '../lib/aztec'
import { exportSecrets, restoreBackup } from '../lib/backup'
import { ciphertexts } from '../lib/ciphertexts'
import { ballotBlocker } from '../lib/circuits'
import { download } from '../lib/download'
import { errorMessage } from '../lib/format'
import { gatedVoter, warmUpGatedVoting } from '../lib/gatedVote'
import type { GatedPoll } from '../lib/gates'
import { pilotPollKey } from '../lib/pilot'
import { GateRegistration } from './GateRegistration'
import { PilotBallot, type BallotTexts } from './PilotBallot'
import type { BallotProps } from './PilotPollPage'
import { Notice } from './PollBits'

const TEXTS: BallotTexts = {
  eligible: 'Registered',
  steps: {
    connecting: 'Connect to Aztec',
    encrypting: 'Encrypt to the committee key and sign',
    proving: 'Prove it in your browser',
    staging: 'Have the CRISP server store it',
    sending: 'Send it to Aztec (about a minute, keep this tab open)',
    confirming: 'Check it on Aztec',
  },
  mask: "A mask is an empty encrypted ballot on a registered voting key. It changes nobody's choice and looks the same as a vote on Aztec, so a ballot on a key does not prove its owner voted.",
  maskOwn: 'Mask my own key',
}

function KeyBallot({ privateKey, ...props }: Omit<BallotProps<GatedPoll>, 'title'> & { privateKey: Hex }) {
  const { poll } = props
  const voter = useMemo(() => gatedVoter(poll.e3Id, privateKey), [poll.e3Id, privateKey])
  return <PilotBallot {...props} slot={slotKeys.address(privateKey)} voters={poll.aztec?.members ?? []} voter={voter} texts={TEXTS} />
}

export function GatedVotePanel({ poll, title, ...props }: BallotProps<GatedPoll>) {
  const { phase } = props
  const queryClient = useQueryClient()
  // Read on every render: registering and restoring a backup both change it.
  const privateKey = slotKeys.get(poll.e3Id)
  const slot = privateKey && slotKeys.address(privateKey)
  // A registration this page saw through, before the poll's logs show it.
  const [justRegistered, setJustRegistered] = useState<string>()
  const registered = slot !== undefined && (slot === justRegistered || (poll.aztec?.members ?? []).some((member) => member.toLowerCase() === slot.toLowerCase()))
  const accepting = phase === 'open' || phase === 'preparing' || phase === 'scheduled'
  const blocker = ballotBlocker(poll.paramSet)
  useEffect(() => {
    if (accepting && !ballotBlocker(poll.paramSet)) void warmUpGatedVoting(poll.paramSet).catch((e) => console.warn('Preparing to vote failed', e))
  }, [accepting, poll.paramSet])
  // A closed poll takes no more inputs: nothing kept in this browser can extend a ballot any more.
  useEffect(() => {
    if (!accepting) void ciphertexts.clear(poll.e3Id)
  }, [accepting, poll.e3Id])

  return (
    <div className="stack" style={{ gap: 16 }}>
      <h2 style={{ fontSize: 20 }}>{!accepting ? 'Voting closed' : registered ? 'Vote' : 'Register to vote'}</h2>
      {accepting && !poll.aztec && <Notice tone="warning">The Aztec node could not be read, so registrations cannot be checked right now.</Notice>}
      {privateKey && registered ? (
        <KeyBallot key={slot} {...props} poll={poll} privateKey={privateKey} />
      ) : (
        accepting &&
        poll.aztec &&
        (blocker ? (
          <Notice tone="warning">{blocker.message}</Notice>
        ) : (
          <GateRegistration
            poll={poll}
            title={title}
            onRegistered={(newSlot) => {
              setJustRegistered(newSlot)
              void queryClient.invalidateQueries({ queryKey: pilotPollKey(poll.path, poll.id) })
            }}
          />
        ))
      )}
      {accepting && <Backup hasKey={registered} />}
    </div>
  )
}

/** The voting key lives in this browser only. */
function Backup({ hasKey }: { hasKey: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string }>()

  async function restore(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const { restored, replaced } = await restoreBackup(await file.text(), localStorage, {
        decide: async () => window.confirm("The backup holds another key than this browser for one of your polls. Use the backup's? A copy of this browser's keys is downloaded first."),
        keepCopy: download,
      })
      setNotice({ tone: 'success', text: `Voting keys restored: ${restored.length + replaced.length}.` })
    } catch (e) {
      setNotice({ tone: 'error', text: errorMessage(e) })
    }
  }

  return (
    <>
      <p className="meta">
        {hasKey && (
          <>
            Your voting key lives in this browser only: back it up, or clearing its storage forfeits this registration. Keep the backup secret: anyone with the file can vote as you.{' '}
            <button className="link-btn" onClick={() => download('crisp-signal-keys.json', exportSecrets())}>
              Download backup
            </button>
            {' · '}
          </>
        )}
        <button className="link-btn" onClick={() => input.current?.click()}>
          Restore from backup
        </button>
        <input ref={input} type="file" accept="application/json" hidden tabIndex={-1} onChange={restore} />
      </p>
      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
    </>
  )
}
