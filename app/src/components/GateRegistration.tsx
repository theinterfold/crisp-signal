import { useEffect, useRef, useState } from 'react'
import { useAccount, useSignTypedData } from 'wagmi'
import type { AztecSession } from '@crisp-e3/aztec'
import { CHAIN } from '../config'
import { errorMessage, shortAddress } from '../lib/format'
import { registerInGatedPoll, registrationSession, requestGateProof, type GateKeys } from '../lib/gatedVote'
import type { GatedPoll } from '../lib/gates'
import { useVoterList } from '../lib/members'
import type { PassportRequest, ProofSummary } from '../lib/zkpassport'
import { ConnectButton } from './ConnectButton'
import { Notice } from './PollBits'

type Status = 'idle' | 'opening' | 'waiting' | 'scanned' | 'proving' | 'registering'

const STATUS_TEXT: Record<Status, string> = {
  idle: '',
  opening: 'Preparing the prover…',
  waiting: 'Scan the code with the ZKPassport app.',
  scanned: 'Review and accept on your phone.',
  proving: 'Your phone is proving. This can take a minute.',
  registering: 'Registering on Aztec (about a minute). Keep this tab open.',
}

/**
 * Passes every gate of the poll and registers this browser's voting key: one transaction, from a fresh Aztec account that the ID proof
 * and the wallet's signature are both bound to. The wallet is asked for first, since a scan is useless to someone who is not listed.
 */
export function GateRegistration({ poll, title, onRegistered }: { poll: GatedPoll; title: string; onRegistered: (slot: string) => void }) {
  const { address, chainId } = useAccount()
  const { signTypedDataAsync } = useSignTypedData()
  const idGate = poll.gates.find((gate) => gate.kind === 'id')
  const listGate = poll.gates.find((gate) => gate.kind === 'list')
  const unknown = poll.gates.some((gate) => gate.kind === 'unknown')
  const list = useVoterList(listGate?.list)
  const [status, setStatus] = useState<Status>('idle')
  const [error, setError] = useState<string>()
  const [request, setRequest] = useState<PassportRequest>()
  const requestRef = useRef<PassportRequest>()
  // Kept with the account the proof is bound to, so that a failed registration can be sent again without another scan.
  const [scanned, setScanned] = useState<{ session: AztecSession; proof: ProofSummary }>()
  useEffect(() => () => requestRef.current?.cancel(), [])

  function closeRequest() {
    requestRef.current?.cancel()
    requestRef.current = undefined
    setRequest(undefined)
  }

  function fail(message: string) {
    closeRequest()
    setStatus('idle')
    setError(message)
  }

  const wallet = chainId === CHAIN.id ? address : undefined
  const listed = wallet && list.data?.members.some((member) => member.toLowerCase() === wallet.toLowerCase())

  async function register(session: AztecSession, proof?: ProofSummary) {
    setError(undefined)
    setStatus('registering')
    // The phone is still told the verdict: only the code is hidden here.
    setRequest(undefined)
    try {
      const keys: GateKeys = { proof }
      if (listGate) {
        if (!wallet || !list.data) throw new Error('Connect the wallet that is on the voter list.')
        keys.listed = { list: list.data, wallet, sign: (typedData) => signTypedDataAsync({ account: wallet, ...typedData }) }
      }
      const { slot } = await registerInGatedPoll(poll, session, keys)
      closeRequest()
      onRegistered(slot)
    } catch (e) {
      console.error('Registration failed', e)
      fail(errorMessage(e))
    }
  }

  async function start() {
    setScanned(undefined)
    setError(undefined)
    setStatus('opening')
    try {
      const session = await registrationSession()
      if (!idGate) return await register(session)
      const opened = await requestGateProof(
        poll,
        session,
        title,
        (proof) => {
          setScanned({ session, proof })
          void register(session, proof)
        },
        {
          onScanned: () => setStatus('scanned'),
          onProving: () => setStatus('proving'),
          onRejected: () => fail('The request was declined in the ZKPassport app.'),
          onError: fail,
        },
      )
      requestRef.current = opened
      setRequest(opened)
      setStatus('waiting')
    } catch (e) {
      console.error('Could not start the registration', e)
      fail(errorMessage(e))
    }
  }

  if (unknown) return <Notice tone="error">One of this poll's conditions is not known to this site, so you cannot register here.</Notice>
  if (listGate && !wallet)
    return (
      <>
        <p className="muted">{address ? `Your wallet signs the registration for ${CHAIN.name}.` : 'Connect the wallet that is on the voter list. Registering takes one signature and no gas.'}</p>
        <div>
          <ConnectButton />
        </div>
      </>
    )
  if (listGate && list.error) return <Notice tone="error">The voter list could not be loaded and checked, so you cannot register: {errorMessage(list.error)}</Notice>
  if (listGate && !list.data) return <p className="muted">Checking the voter list…</p>
  if (listGate && !listed && status === 'idle')
    return <Notice tone="warning">{shortAddress(wallet!)} is not on this poll's voter list, so it cannot vote. If you run or stake in a Session node, connect the wallet you did that with.</Notice>

  const busy = status !== 'idle'
  const opened = poll.aztec?.opened ?? false
  return (
    <div className="stack" style={{ gap: 12 }}>
      <p className="muted">
        {idGate && 'Prove you are eligible with ZKPassport. Your document stays on your phone. '}
        {listGate && `${idGate ? 'Then sign' : 'Sign'} with ${shortAddress(wallet!)}, the wallet on the voter list.`}
      </p>
      {listGate && <Notice tone="warning">Anyone can see that this wallet registered, and which voting key it registered. How you vote stays secret.</Notice>}
      {request && (
        <div className="qr">
          <img src={request.qr} alt="ZKPassport request QR code" />
          <a className="small" href={request.url} target="_blank" rel="noreferrer">
            On your phone? Open in ZKPassport
          </a>
        </div>
      )}
      {busy && (
        <div className="row small">
          <span className="spinner" /> {status === 'registering' && listGate ? 'Sign in your wallet, then keep this tab open while it registers on Aztec (about a minute).' : STATUS_TEXT[status]}
        </div>
      )}
      {!opened && <Notice>Registration opens once the poll has reached Aztec, a few minutes after it was created.</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {!busy && scanned && (
        <button className="btn block" onClick={() => void register(scanned.session, scanned.proof)}>
          Try the registration again (same proof)
        </button>
      )}
      {!busy && (
        <button className={scanned ? 'btn ghost block' : 'btn block'} disabled={!opened} onClick={start}>
          {scanned ? 'Scan again instead' : idGate ? 'Verify with ZKPassport' : 'Sign and register'}
        </button>
      )}
      {busy && status !== 'registering' && (
        <button
          className="btn ghost sm"
          onClick={() => {
            closeRequest()
            setStatus('idle')
          }}
        >
          Cancel
        </button>
      )}
    </div>
  )
}
