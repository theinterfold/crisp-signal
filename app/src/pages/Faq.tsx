import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'

const FAQ: { question: string; answer: ReactNode }[] = [
  {
    question: 'What happens to my identity documents?',
    answer: (
      <>
        Your identity document data <a href="https://zkpassport.id/privacy-policy">stays on your device</a>. With ZKPassport, you
        prove that you hold a qualifying document and meet the poll's eligibility criteria.
      </>
    ),
  },
  {
    question: 'Can anyone see how I voted?',
    answer: (
      <>
        Your vote is encrypted in your browser. Not even an individual member of the committee can decrypt it. Votes are tallied
        while encrypted, and only the aggregate tally is decrypted. With{' '}
        <a href="https://blog.theinterfold.com/vote-masking-receipt-freeness-secret-ballots/">vote masking</a>, votes can be made
        receipt-free, meaning you cannot reliably prove how you ultimately voted. This is an important protection against bribery
        and coercion.
      </>
    ),
  },
  {
    question: 'Can someone discover that I participated?',
    answer:
      'Keeping a vote secret is different from hiding the fact that someone voted. Registration and ballot activity remain observable, and device access, network metadata, or transaction timing may reveal participation.',
  },
  {
    question: 'Do I need a crypto wallet?',
    answer:
      'No. Voters do not need an external crypto wallet, and transaction fees are sponsored. Only poll creators need to connect a wallet to create a poll.',
  },
]

export function FaqPage() {
  return (
    <div style={{ maxWidth: 760 }}>
      <span className="eyebrow">CRISP Signal</span>
      <h1 style={{ margin: '8px 0 24px' }}>FAQ</h1>
      <div className="stack">
        {FAQ.map(({ question, answer }) => (
          <section className="card" key={question} style={{ marginTop: 0 }}>
            <h2 style={{ margin: '0 0 10px' }}>{question}</h2>
            <p className="muted">{answer}</p>
          </section>
        ))}
      </div>
      <p className="muted" style={{ marginTop: 28 }}>
        Interested in using private polling in your organisation?{' '}
        <a href="https://www.theinterfold.com/participate">Get in touch</a> to explore a pilot.
      </p>
      <p className="muted small" style={{ marginTop: 12 }}>
        <Link to="/about">How it works</Link> — the full walkthrough and testnet limits.
      </p>
    </div>
  )
}
