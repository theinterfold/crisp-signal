import { MembersVotePanel } from '../components/MembersVotePanel'
import { PilotPollPage } from '../components/PilotPollPage'
import { VoterListSummary } from '../components/VoterListSummary'
import { shortHex } from '../lib/format'
import { loadMembersPoll } from '../lib/members'

/** A poll of the voter-list board (testnet pilot): one ballot per listed address, signed by its wallet and cast on Aztec. */
export const MembersPollPage = () => (
  <PilotPollPage
    path="list"
    kind="Voter-list"
    load={loadMembersPoll}
    voters={(poll) => <VoterListSummary creator={poll.creator} list={poll} />}
    panel={(props) => <MembersVotePanel {...props} />}
    details={(poll) => (
      <>
        <dt>Voter list</dt>
        <dd className="mono" title={poll.censusCid}>
          {shortHex(poll.censusCid)}
        </dd>
      </>
    )}
  />
)
