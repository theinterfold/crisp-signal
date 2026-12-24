import { useEffect, useMemo } from 'react'
import type { Address } from 'viem'
import { useAccount, useSignTypedData } from 'wagmi'
import { CHAIN } from '../config'
import { ciphertexts } from '../lib/ciphertexts'
import { ballotBlocker } from '../lib/circuits'
import { errorMessage, shortAddress } from '../lib/format'
import { useVoterList, votesOf, type MembersPoll, type VoterList } from '../lib/members'
import { listVoter, warmUpListVoting } from '../lib/membersVote'
import type { Phase } from '../lib/phase'
import { ConnectButton } from './ConnectButton'
import { PilotBallot, type BallotTexts } from './PilotBallot'
import { Notice } from './PollBits'

const TEXTS: BallotTexts = {
  eligible: 'On the voter list',
  steps: {
    connecting: 'Connect to Aztec',
    encrypting: 'Encrypt the ballot',
    signing: 'Sign the encrypted ballot in your wallet',
    proving: 'Prove it in your browser',
    staging: 'Sign the request to store it, and store it',
    sending: 'Send it to Aztec (about a minute, keep this tab open)',
    confirming: 'Check it on Aztec',
  },
  mask: "A mask is an empty encrypted ballot on a listed address. It changes nobody's choice and looks the same as a vote on Aztec, so a ballot on an address does not prove its owner voted. Only the CRISP server can see that a mask on another address came from you.",
  maskOwn: 'Mask my own address',
}

/** Votes with the connected wallet, if it is on the list. */
function ListBallot({ poll, list, phase, options, wallet, labelsProblem }: { poll: MembersPoll; list: VoterList; phase: Phase; options: string[]; wallet: Address; labelsProblem?: string }) {
  const { signTypedDataAsync } = useSignTypedData()
  const voter = useMemo(() => listVoter(poll.e3Id, list, wallet, (typedData) => signTypedDataAsync({ account: wallet, ...typedData })), [poll.e3Id, list, wallet, signTypedDataAsync])
  const accepting = phase === 'open' || phase === 'preparing' || phase === 'scheduled'
  if (accepting && !list.members.some((member) => member.toLowerCase() === wallet.toLowerCase()))
    return (
      <Notice tone="warning">
        {shortAddress(wallet)} is not on this poll's voter list, so it cannot vote. If another wallet of yours is, connect that one.
      </Notice>
    )
  const votes = votesOf(list, wallet)
  const texts = votes > 1 ? { ...TEXTS, eligible: `On the voter list with ${votes.toLocaleString('en')} votes, all for the option you pick` } : TEXTS
  return <PilotBallot poll={poll} phase={phase} options={options} labelsProblem={labelsProblem} slot={wallet} voters={list.members} voter={voter} texts={texts} />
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
          <ListBallot key={address} poll={poll} list={list.data} phase={phase} options={options} wallet={address} labelsProblem={labelsProblem} />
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
