import { errorMessage, shortAddress } from '../lib/format'
import { useVoterList, type VoterListRef } from '../lib/members'
import type { PilotPoll } from '../lib/pilot'
import { groupVoters, useSessionNodes } from '../lib/sessionNodes'
import { ExplorerLink } from './ExplorerLink'
import { Notice } from './PollBits'

/** Who is on the list, by Session's own contract. The creator's word is never shown as fact. */
export function VoterListSummary({ creator, list: ref }: { creator: PilotPoll['creator']; list: VoterListRef }) {
  const { data: snapshot, error } = useSessionNodes()
  const { data: list, error: listError } = useVoterList(ref)
  if (!list)
    return listError ? <Notice tone="error">The voter list could not be loaded and checked: {errorMessage(listError)}</Notice> : <p className="muted small">Checking the voter list…</p>
  const groups = snapshot && groupVoters(snapshot, list.members)
  const { votes } = list
  // One vote per node is Session's own count. Any vote beyond that is the creator's word.
  const favoured = votes && groups ? list.members.filter((member, i) => votes[i] > Math.max(1, groups.nodes(member))) : []
  const labels = { operator: 'Node operator', contributor: 'Staking contributor', other: 'Added by the creator' }
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="chips">
        <span className="chip">
          {list.members.length} {list.members.length === 1 ? 'address' : 'addresses'}, {votes ? `${votes.reduce((sum, n) => sum + n, 0).toLocaleString('en')} votes in all` : 'one vote each'}
        </span>
        {groups && groups.operators > 0 && (
          <span className="chip">
            {groups.operators} of {groups.allOperators} Session node operators
          </span>
        )}
        {groups && groups.contributors > 0 && (
          <span className="chip">
            {groups.contributors} of {groups.allContributors} staking contributors
          </span>
        )}
        {groups && groups.others > 0 && <span className="chip">{groups.others} added by the creator</span>}
      </div>
      {error && <Notice tone="warning">Could not check the list against the Session nodes: {errorMessage(error)}</Notice>}
      {snapshot && groups && groups.operators + groups.contributors > 0 && (
        <p className="muted small">
          Checked by this site against{' '}
          <a href={`https://arbiscan.io/address/${snapshot.contract}`} target="_blank" rel="noreferrer">
            Session's node contract
          </a>{' '}
          at Arbitrum block {snapshot.block}. Later changes to the nodes are not reflected.
        </p>
      )}
      {votes && (
        <Notice tone="warning">Some addresses have more than one vote. Only the total is published, but with few voters it can show how those with the most votes voted.</Notice>
      )}
      {favoured.length > 0 && (
        <Notice tone="warning">
          {favoured.length === 1 ? '1 address has' : `${favoured.length} addresses have`} more votes than the Session nodes they run. The poll's creator chose that.
        </Notice>
      )}
      {groups && groups.others > 0 && (
        <Notice>
          <ExplorerLink chain="l1" kind="address" id={creator} label={shortAddress(creator)} /> added {groups.others === list.members.length ? 'every address' : `${groups.others} of the addresses`}. This
          site does not check who they are.
        </Notice>
      )}
      <details className="fold plain">
        <summary>Show the addresses</summary>
        <div className="mono small" style={{ maxHeight: 260, overflow: 'auto', marginTop: 10 }}>
          {list.members.map((member, i) => (
            <div key={member}>
              {member}
              {groups && <span className="muted"> {labels[groups.of(member)]}</span>}
              {votes && <span className="muted"> · {votes[i] === 1 ? '1 vote' : `${votes[i].toLocaleString('en')} votes`}</span>}
            </div>
          ))}
        </div>
      </details>
    </div>
  )
}
