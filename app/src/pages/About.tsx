import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { IS_MAINNET } from '../config'

const STEPS = [
  {
    title: 'An organiser opens a poll',
    body: 'The question goes to IPFS and the poll board on Ethereum asks the Interfold for a CRISP round on Aztec. A committee of ciphernodes generates a shared key; no single node can decrypt.',
  },
  {
    title: 'Voters prove eligibility',
    body: "ZKPassport proves on the phone that the passport or ID meets the poll's rules. The browser then registers straight on Aztec with fees sponsored: no wallet, no gas. The poll learns only a per-poll document identifier, so one document registers once.",
  },
  {
    title: 'Ballots are encrypted in the browser',
    body: 'The vote is encrypted to the committee key, with a zero-knowledge proof that it is valid. The CRISP server stores the ciphertext and the ballot is cast on Aztec. Voters can recast; the latest ballot counts.',
  },
  {
    title: 'Masks defeat receipts',
    body: "Any registered voter can add a mask to a verified voter's slot: an empty ballot that leaves the choice unchanged. On-chain it looks like a vote or a re-vote, so nobody can prove to a briber how they voted.",
  },
  {
    title: 'Only the total is decrypted',
    body: 'When voting closes the round is sealed on Aztec and, once the epoch is proven, its input root reaches Ethereum. Ballots are summed while encrypted and the committee decrypts only the sum, usually 1–3 hours after close.',
  },
]

const LIMITS: ReactNode[] = [
  'Eligibility is per document: someone with two qualifying documents (say a passport and an ID card) can register twice.',
  "Verification trusts ZKPassport's circuits and its certificate registry on Aztec.",
  IS_MAINNET
    ? 'Polls are signals: nothing is executed on-chain. Not for formal elections.'
    : 'This demo runs on Sepolia and the Aztec testnet with mock compute verification and non-production cryptographic parameters. Not for sensitive polling or formal elections.',
  'Your slot keys live in this browser: back them up, as clearing its storage loses them. No Aztec account is kept.',
  ...(IS_MAINNET ? [] : ['Polls that accept mock IDs are open to anyone: rehearsals only.']),
  'Masks are optional; their protection depends on use.',
  'To sponsor fees, the CRISP server sees the IP address of your registration and ballot requests, and could use it to tell a ballot from a mask. It uses IP addresses only for in-memory rate limiting and never stores them; an oblivious relay (OHTTP) is planned. The Aztec node, the ZKPassport relay, the Ethereum endpoint and the IPFS gateway also see your IP address.',
  'Aggregate results can reveal individual choices, especially in small groups.',
  <>
    A colluding threshold of ciphernodes can decrypt individual ballots. <a href="https://docs.theinterfold.com/learn">Security assumptions</a>
  </>,
]

export function AboutPage() {
  return (
    <div className="doc">
      <header className="hero">
        <h1>How it works</h1>
        <p>Polls are signals: results are published, nothing is executed.</p>
      </header>
      <section className="card">
        {STEPS.map((step, i) => (
          <div className="doc-step" key={step.title}>
            <span className="num">{String(i + 1).padStart(2, '0')}</span>
            <div>
              <h2>{step.title}</h2>
              <p>{step.body}</p>
            </div>
          </div>
        ))}
      </section>
      <section className="card">
        <span className="section-label">Limits to know</span>
        <ul className="limits">
          {LIMITS.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      </section>
      <div className="row" style={{ marginTop: 24 }}>
        <Link to="/create" className="btn">
          Create a poll
        </Link>
        <Link to="/" className="btn secondary">
          Featured polls
        </Link>
        <span className="meta" style={{ marginLeft: 'auto' }}>
          <a href="https://github.com/theinterfold/crisp-signal">Technical docs</a> · <a href="https://docs.theinterfold.com/CRISP/introduction">About CRISP</a>
        </span>
      </div>
    </div>
  )
}
