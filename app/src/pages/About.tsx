import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { IS_MAINNET } from '../config'

const STEPS = [
  {
    title: 'An organiser opens a poll',
    body: 'The question and options go to IPFS. The poll board, one transaction on Ethereum, asks the Interfold for a CRISP round that runs on Aztec. A committee of ciphernodes generates a shared key; no single node can decrypt alone.',
  },
  {
    title: 'Voters prove eligibility with ZKPassport',
    body: "The ZKPassport app reads the passport or ID card chip and proves on the phone that its holder meets the rules: a minimum age and a nationality rule (only, or all but, a list of countries), if the poll sets them. The voter's browser proves the registration straight into the poll's contract on Aztec, paid by a fee-sponsoring contract on Aztec, so there is no Ethereum wallet and no gas for voters. The poll learns a per-poll identifier for the document, so the same document cannot register twice.",
  },
  {
    title: 'Ballots are encrypted and proven in the browser',
    body: 'The vote is encrypted to the committee key with fully homomorphic encryption, and a zero-knowledge proof shows it is a valid ballot for a registered address. The CRISP server stores the ciphertext and attests it, and the ballot is cast on Aztec. Voters can recast; the latest ballot counts.',
  },
  {
    title: 'Masks make vote receipts unreliable',
    body: "Any registered voter can add a mask to a verified voter's slot: an empty encrypted ballot that leaves the slot's choice unchanged. On-chain a mask looks exactly like a vote or a re-vote, so a voter cannot reliably prove to a briber or coercer how they voted from onchain activity.",
  },
  {
    title: 'Only the tally is decrypted',
    body: 'When voting closes, the round is sealed on Aztec and, once Aztec has proven the epoch, its input root reaches Ethereum. The encrypted ballots are then summed while still encrypted, and the committee decrypts only that sum and publishes it on Ethereum, usually 1–3 hours after voting closes. Individual choices are never decrypted.',
  },
]

const LIMITS: ReactNode[] = [
  'Eligibility is per document: someone with two qualifying documents (for example a passport and an ID card) can register twice.',
  'Verification trusts ZKPassport\'s circuits and its certificate registry on Aztec, which ZKPassport administers.',
  IS_MAINNET
    ? 'Polls are signals: nothing is executed on-chain, and the app is not intended for formal elections.'
    : 'This demo runs on Ethereum Sepolia and the Aztec testnet, with mock compute verification and non-production cryptographic parameters. It is not intended for sensitive polling or formal elections.',
  'Your per-poll slot keys live in this browser: clearing its storage loses them, so download the backup the poll page offers. No Aztec account is kept: every transaction is sent from a fresh one.',
  ...(IS_MAINNET ? [] : ['Polls that accept mock IDs are open to anyone: use them for rehearsals only.']),
  'Masks are optional; their protection depends on their use.',
  "Fee sponsoring goes through the CRISP server: to get a fee ticket your browser sends it the proof of your registration, and the staging pass of each ballot or mask. The server operator, or anyone who controls its reverse proxy, could join the IP addresses of those requests and so tell a ballot for your own slot from a mask. The server uses IP addresses only for in-memory rate limiting and never stores or logs them. An oblivious relay (OHTTP) is the planned mitigation. The Aztec node provider your browser sends transactions through sees your IP address too, and since the slots are public on Aztec it can draw the same conclusion; so do the ZKPassport relay, the Ethereum endpoint and the IPFS gateway for what they serve.",
  'Aggregate results can reveal individual choices, particularly in small groups.',
  <>
    Ballot confidentiality depends on the committee threshold: a colluding threshold of ciphernodes can decrypt individual
    ballots. <a href="https://docs.theinterfold.com/learn">Security assumptions</a>
  </>,
]

export function AboutPage() {
  return (
    <div style={{ maxWidth: 760 }}>
      <span className="eyebrow">How it works</span>
      <h1 style={{ margin: '8px 0 16px' }}>How private polling works</h1>
      <p className="muted" style={{ marginBottom: 32 }}>
        CRISP Signal combines three systems: ZKPassport for private identity checks, the Interfold for threshold
        key management and encrypted computation, and CRISP for coercion-resistant ballots and tallying. Polls are
        signalling only: results are published, nothing is executed.
      </p>
      <div className="stack">
        {STEPS.map((step, i) => (
          <section className="card" key={step.title} style={{ marginTop: 0 }}>
            <span className="eyebrow">Step {i + 1}</span>
            <h2 style={{ margin: '6px 0 10px' }}>{step.title}</h2>
            <p className="muted">{step.body}</p>
          </section>
        ))}
        <section className="card" style={{ marginTop: 0 }}>
          <h2 style={{ marginBottom: 10 }}>Limits to know</h2>
          <ul className="muted" style={{ margin: 0, paddingLeft: 18 }}>
            {LIMITS.map((l, i) => (
              <li key={i} style={{ marginBottom: 6 }}>
                {l}
              </li>
            ))}
          </ul>
        </section>
      </div>
      <p className="muted small" style={{ marginTop: 28 }}>
        <a href="https://github.com/theinterfold/crisp-signal">Technical documentation</a> &nbsp;|&nbsp;{' '}
        <a href="https://docs.theinterfold.com/CRISP/introduction">Introduction to CRISP</a>
      </p>
      <div className="row" style={{ marginTop: 16 }}>
        <Link to="/create" className="btn">
          Create a poll
        </Link>
        <Link to="/" className="btn secondary">
          Browse polls
        </Link>
      </div>
    </div>
  )
}
