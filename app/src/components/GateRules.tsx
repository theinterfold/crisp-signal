import { eligibilityChips } from '../lib/format'
import { pollRulesOf, type GatedPoll, type PollGate } from '../lib/gates'
import { Notice } from './PollBits'
import { VoterListSummary } from './VoterListSummary'

function GateRule({ gate, creator }: { gate: PollGate; creator: GatedPoll['creator'] }) {
  switch (gate.kind) {
    case 'id':
      return (
        <>
          <strong className="small">An ID, checked with ZKPassport</strong>
          <div className="chips">
            {eligibilityChips(pollRulesOf(gate.rules)).map((chip) => (
              <span className="chip" key={chip}>
                {chip}
              </span>
            ))}
          </div>
        </>
      )
    case 'list':
      return (
        <>
          <strong className="small">A wallet on the voter list</strong>
          <VoterListSummary creator={creator} list={gate.list} />
        </>
      )
    case 'unknown':
      return (
        <>
          <strong className="small">Another condition</strong>
          <Notice tone="warning">{gate.problem} It cannot say who may vote, so you cannot register here.</Notice>
        </>
      )
  }
}

/** Every condition a voter of the poll must meet. */
export function GateRules({ poll }: { poll: GatedPoll }) {
  return (
    <>
      {poll.gates.length > 1 && <p className="muted small">Voters must meet all {poll.gates.length} conditions.</p>}
      {poll.gates.map((gate, i) => (
        <div className="stack" style={{ gap: 8 }} key={i}>
          <GateRule gate={gate} creator={poll.creator} />
        </div>
      ))}
    </>
  )
}
