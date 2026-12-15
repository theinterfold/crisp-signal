import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ZKPASSPORT_AZTEC_NETWORK, ZKPASSPORT_DOMAIN } from '../config'
import { crispAztecProgramAbi } from '../lib/abi'
import { createTransactionAccount, getClient, loadRound, type TransactionAccount, useEngineStep, loadZkPassportRequirements, slotKeys } from '../lib/aztec'
import { errorMessage } from '../lib/format'
import { boardAllowsMockDocuments, rulesOfAztecRound, useRulesCheck, type Poll } from '../lib/polls'
import { registerSlot } from '../lib/vote'
import { publicClient } from '../lib/chain'
import { aztecNetworkOf, requestPassportProof, type PassportRequest, type ProofSummary } from '../lib/zkpassport'
import { Notice } from './PollBits'

type Status = 'idle' | 'opening' | 'waiting' | 'scanned' | 'proving' | 'registering'

const STATUS_TEXT: Record<Status, string> = {
  idle: '',
  opening: 'Preparing your Aztec account and the prover…',
  waiting: 'Scan the code with the ZKPassport app.',
  scanned: 'Request opened on your phone. Review it and accept.',
  proving: 'Your phone is generating the proof. This can take a minute.',
  registering: 'Registering on Aztec: your browser proves the transaction, about a minute. Keep this tab open.',
}

/**
 * Proves eligibility with ZKPassport and registers the voter's slot in the poll's census on Aztec: one registration per document.
 *
 * The `compressed` proof is bound to a fresh Aztec account made for this registration alone (and never stored), which proves
 * and sends `register` from the browser; no Ethereum wallet is needed. The slot registered is an EVM key made for this poll and kept
 * in this browser, so nothing links the account, the document and the slot on chain, and nothing links this account to the voter's
 * later transactions (each is sent from an account of its own).
 */
export function PassportStep({ poll, title, onRegistered }: { poll: Poll; title: string; onRegistered: () => void }) {
  const queryClient = useQueryClient()
  const { rules: announced } = poll
  const check = useRulesCheck(poll)
  const [status, setStatus] = useState<Status>('idle')
  const [error, setError] = useState<string>()
  const [request, setRequest] = useState<PassportRequest>()
  const requestRef = useRef<PassportRequest>()
  // The account the proof is bound to: it must send the registration, so it is made before the proof is asked for.
  const accountRef = useRef<TransactionAccount>()
  // The proof of a registration that failed, kept with its account (and the account's ticket): the retry sends the same transaction again
  // with the same ticket. A new scan makes a new account and asks for a new ticket, which the server refuses while the first is still valid.
  const [retryable, setRetryable] = useState<ProofSummary>()
  const engine = useEngineStep()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!engine) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [engine])
  const statusText = status === 'opening' && engine ? `${engine.label}… ${Math.max(0, Math.round((now - engine.since) / 1000))} s` : STATUS_TEXT[status]

  useEffect(() => () => requestRef.current?.cancel(), [])

  function reset() {
    requestRef.current?.cancel()
    requestRef.current = undefined
    setRequest(undefined)
  }

  function fail(message: string) {
    reset()
    setStatus('idle')
    setError(message)
  }

  async function finished() {
    reset()
    setStatus('idle')
    await queryClient.invalidateQueries({ queryKey: ['poll', poll.id.toString()] })
    await queryClient.invalidateQueries({ queryKey: ['polls'] })
    onRegistered()
  }

  async function register(proof: ProofSummary) {
    setRetryable(undefined)
    setStatus('registering')
    // The phone is still told the verdict: hide the code, and cancel the request once the registration is over.
    setRequest(undefined)
    try {
      const account = accountRef.current
      if (!account) throw new Error('The account the proof is bound to is gone; start again.')
      await registerSlot({ e3Id: poll.e3Id, proof: proof.result, account })
      await finished()
    } catch (e) {
      console.error('Registration failed', e)
      setRetryable(proof)
      fail(`${errorMessage(e)} (ZKPassport proof ${proof.name ?? 'unnamed'}, circuits ${proof.version ?? 'unknown'})`)
    }
  }

  async function start() {
    setRetryable(undefined)
    accountRef.current = undefined
    setError(undefined)
    setStatus('opening')
    try {
      const aztecRound = await loadRound(poll.e3Id)
      if (!aztecRound.opened) throw new Error('The round is not open on Aztec yet: the keeper has not relayed it from Ethereum. Try again in a few minutes.')

      const scope = await publicClient.readContract({ address: poll.program, abi: crispAztecProgramAbi, functionName: 'scopeOf', args: [poll.e3Id] })
      // Made before anything is registered with it, so a crash cannot orphan a registration.
      slotKeys.getOrCreate(poll.e3Id)
      const client = await getClient()
      const account = await createTransactionAccount()
      accountRef.current = account
      const requirements = await loadZkPassportRequirements(client)
      // Eligibility is what the round on Aztec holds (it enforces every registration): the ZKPassport request is made from it, and a
      // poll whose round differs from what Ethereum announced, or asks for mock documents of a board that refuses them, is refused.
      const round = await client.getRound(poll.e3Id)
      if (!round) throw new Error('The round is not open on Aztec yet: the keeper has not relayed it from Ethereum. Try again in a few minutes.')
      const rules = rulesOfAztecRound(announced, round)
      if (rules.allowMockDocuments && !(await boardAllowsMockDocuments())) {
        throw new Error('This poll accepts test documents, which this network does not allow. Do not register for this poll.')
      }
      const aztecNetwork = aztecNetworkOf(ZKPASSPORT_AZTEC_NETWORK)
      const opened = await requestPassportProof(
        {
          domain: ZKPASSPORT_DOMAIN,
          scope,
          rules,
          validitySeconds: requirements.validitySeconds,
          purpose: `Check you are eligible to vote in "${title}"`,
          aztecAddress: account.address.toString(),
          aztecNetwork,
          expected: { circuitsVersion: requirements.circuitsVersion },
          onProof: (proof) => {
            void register(proof)
            return true
          },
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
      console.error('Could not start the ZKPassport request', e)
      fail(errorMessage(e))
    }
  }

  const busy = status !== 'idle'
  const registering = status === 'registering'
  const rulesVerdict = check.data
  const blocked = rulesVerdict && !rulesVerdict.ok ? rulesVerdict.reason : undefined

  return (
    <div className="stack" style={{ gap: 12 }}>
      {request && !registering && (
        <div className="qr">
          <img src={request.qr} alt="ZKPassport request QR code" />
          <a className="small" href={request.url} target="_blank" rel="noreferrer">
            On your phone? Open in ZKPassport
          </a>
        </div>
      )}
      {busy && (
        <div className="row small">
          <span className="spinner" /> {statusText}
        </div>
      )}
      {blocked && <Notice tone="error">{blocked} Do not register for this poll.</Notice>}
      {check.error && <Notice tone="warning">Could not check the poll's nationality rule: {errorMessage(check.error)}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {!busy && retryable && (
        <button className="btn block" onClick={() => void register(retryable)}>
          Retry the registration (same proof)
        </button>
      )}
      {!busy && (
        <button className={retryable ? 'btn ghost block' : 'btn block'} disabled={!rulesVerdict?.ok} onClick={start}>
          {retryable ? 'Scan again instead' : 'Verify with ZKPassport'}
        </button>
      )}
      {busy && !registering && (
        <button
          className="btn ghost sm"
          onClick={() => {
            reset()
            setStatus('idle')
          }}
        >
          Cancel
        </button>
      )}
    </div>
  )
}
