import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { MEMBERS } from '../config'

const FAQ: { question: string; answer: ReactNode }[] = [
  {
    question: 'What happens to my identity documents?',
    answer: (
      <>
        Your document data <a href="https://zkpassport.id/privacy-policy">stays on your device</a>. ZKPassport only proves that you hold a qualifying document that meets the poll's rules.
      </>
    ),
  },
  {
    question: 'Can anyone see how I voted?',
    answer: (
      <>
        No. Your vote is encrypted in your browser and tallied while encrypted; only the total is decrypted. With{' '}
        <a href="https://blog.theinterfold.com/vote-masking-receipt-freeness-secret-ballots/">vote masking</a> you also cannot reliably prove how you voted, which protects against bribery and
        coercion.
      </>
    ),
  },
  {
    question: 'Can someone discover that I participated?',
    answer: 'A secret vote is not a hidden one. Registration and ballot activity are observable, and device access, network metadata or timing may reveal participation.',
  },
  {
    question: 'Why can I not browse every poll?',
    answer:
      'Polls are unlisted: a poll creator shares its link with voters, and the home page shows a few featured polls. Unlisted is not private: every poll is public on Ethereum and IPFS, where anyone can find it.',
  },
  {
    question: 'Do I need a crypto wallet?',
    answer: `No. Voters need no wallet and fees are sponsored. Only poll creators connect a wallet.${MEMBERS ? ' The exception is a voter-list poll.' : ''}`,
  },
  ...(MEMBERS
    ? [
        {
          question: 'What is a voter-list poll?',
          answer:
            "A pilot on this testnet: only the Ethereum addresses on a fixed list can vote, for example the people who run or stake in Session nodes. You vote by signing with the listed wallet. Your choice is secret and only the total is revealed, but anyone can see which addresses have a ballot. The list is public on IPFS, and its fingerprint is on Ethereum, so your browser can check that nobody changed it. Contract wallets, such as a Safe, cannot vote yet.",
        },
      ]
    : []),
]

export function FaqPage() {
  return (
    <div className="doc">
      <header className="hero">
        <h1>FAQ</h1>
      </header>
      <section className="card">
        {FAQ.map(({ question, answer }, i) => (
          <details className="faq-item" key={question} open={i === 0}>
            <summary>{question}</summary>
            <p>{answer}</p>
          </details>
        ))}
      </section>
      <p className="meta" style={{ marginTop: 24 }}>
        Want private polling for your organisation? <a href="https://www.theinterfold.com/participate">Get in touch</a> · <Link to="/about">How it works</Link>
      </p>
    </div>
  )
}
