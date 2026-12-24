import { GatedVotePanel } from '../components/GatedVotePanel'
import { GateRules } from '../components/GateRules'
import { PilotPollPage } from '../components/PilotPollPage'
import { ExplorerLink } from '../components/ExplorerLink'
import { loadGatedPoll } from '../lib/gates'

/** A poll of the board with gates (testnet pilot): voters pass every gate once, to register a voting key, and vote with that key. */
export const GatedPollPage = () => (
  <PilotPollPage
    path="gated"
    kind="Gated"
    load={loadGatedPoll}
    voters={(poll) => <GateRules poll={poll} />}
    panel={(props) => <GatedVotePanel {...props} />}
    details={(poll) => (
      <>
        <dt>Registered voters</dt>
        <dd>{poll.aztec?.members.length ?? 'The Aztec node cannot be read'}</dd>
        {poll.gates.map(({ gate }, i) => (
          <GateRow key={i} index={i} address={gate.contractAddress} />
        ))}
      </>
    )}
  />
)

const GateRow = ({ index, address }: { index: number; address: string }) => (
  <>
    <dt>Gate {index + 1}</dt>
    <dd>
      <ExplorerLink chain="aztec" kind="contract" id={address} />
    </dd>
  </>
)
