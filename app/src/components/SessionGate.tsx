import { MAX_LIST_SIZE } from '../lib/voterList'
import type { Gate, Voters } from '../lib/sessionNodes'
import { Notice } from './PollBits'

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Any addresses the creator pastes. */
export function CustomList({ value, onChange, voters }: { value: string; onChange: (value: string) => void; voters?: Voters }) {
  return (
    <div className="field">
      <label htmlFor="custom-list">Ethereum addresses</label>
      <textarea id="custom-list" className="textarea mono" value={value} onChange={(e) => onChange(e.target.value)} placeholder={'0x…\n0x…'} spellCheck={false} />
      <span className="hint">
        One vote each; duplicates count once. {voters && `${plural(voters.members.length, 'voter', 'voters')} of ${MAX_LIST_SIZE.toLocaleString('en')} at most. `}The list is public on IPFS and cannot change once the poll is created.
      </span>
    </div>
  )
}

/**
 * Picks who can vote from the Session community: node operators, their stakers, extra addresses, or a mix. `onePerPerson`: the poll
 * also asks for an ID, so nobody has more than one vote.
 */
export function SessionGate({ gate, onChange, voters, onePerPerson }: { gate: Gate; onChange: (gate: Gate) => void; voters?: Voters; onePerPerson: boolean }) {
  const total = voters?.votes?.reduce((sum, n) => sum + n, 0)
  const set = (change: Partial<Gate>) => onChange({ ...gate, ...change })
  return (
    <>
      <label className="toggle">
        <input type="checkbox" checked={gate.operators} onChange={(e) => set({ operators: e.target.checked })} />
        <span>
          <strong>Session node operators</strong>
          <span className="hint">{onePerPerson ? 'One vote each, however many nodes they run.' : 'One vote each, or one for every node they run.'}</span>
        </span>
      </label>
      {gate.operators && !onePerPerson && (
        <div className="field">
          <span className="label">Operators get</span>
          <div className="segmented">
            {([false, true] as const).map((perNode) => (
              <button type="button" key={String(perNode)} className={gate.perNode === perNode ? 'active' : ''} aria-pressed={gate.perNode === perNode} onClick={() => set({ perNode })}>
                {perNode ? 'One vote per node' : 'One vote each'}
              </button>
            ))}
          </div>
          {gate.perNode && (
            <Notice tone="warning">
              An operator with 40 nodes has 40 votes, cast together for one option. Only the total is published, but with few voters it can show how the largest operators voted.
            </Notice>
          )}
        </div>
      )}
      {gate.operators && (
        <div className="field">
          <label htmlFor="min-nodes">Running at least this many nodes</label>
          <input id="min-nodes" className="input" type="number" min={1} value={gate.minNodes} onChange={(e) => set({ minNodes: Math.max(1, Math.floor(Number(e.target.value))) })} />
        </div>
      )}
      <label className="toggle">
        <input type="checkbox" checked={gate.contributors} onChange={(e) => set({ contributors: e.target.checked })} />
        <span>
          <strong>Staking contributors</strong>
          <span className="hint">People who stake in someone else's node and run none themselves.</span>
        </span>
      </label>
      {gate.contributors && (
        <div className="field">
          <label htmlFor="min-stake">Staking at least this much SESH</label>
          <input id="min-stake" className="input" type="number" min={0} step="any" value={gate.minStake} onChange={(e) => set({ minStake: Math.max(0, Number(e.target.value)) })} />
          <span className="hint">Each gets a full vote, and some stakes are tiny. A minimum keeps votes from being nearly free.</span>
        </div>
      )}
      {(gate.operators || gate.contributors) && (
        <div className="field">
          <label htmlFor="nodes">Only these nodes (optional)</label>
          <textarea id="nodes" className="textarea mono" value={gate.nodes} onChange={(e) => set({ nodes: e.target.value })} placeholder="Node ids or public keys" spellCheck={false} />
        </div>
      )}
      <div className="field">
        <label htmlFor="extra">Extra addresses (optional)</label>
        <textarea id="extra" className="textarea mono" value={gate.extra} onChange={(e) => set({ extra: e.target.value })} placeholder={'0x…\n0x…'} spellCheck={false} />
      </div>
      <p className="muted small">
        {voters
          ? `${plural(voters.members.length, 'voter', 'voters')} of ${MAX_LIST_SIZE.toLocaleString('en')} at most: ${plural(voters.operators, 'operator', 'operators')}, ${plural(voters.contributors, 'contributor', 'contributors')}, ${voters.extra} extra.${total ? ` ${total.toLocaleString('en')} votes in all.` : ''} The list is public on IPFS and cannot change once the poll is created.`
          : 'Loading the Session nodes…'}
      </p>
    </>
  )
}
