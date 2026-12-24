import type { HeadStatus } from '../lib/vote'
import { ExplorerLink } from './ExplorerLink'

/** The Aztec transaction of an input. */
export function TxHash({ hash }: { hash: string }) {
  return (
    <>
      {' '}
      Aztec tx <ExplorerLink chain="aztec" kind="tx" id={hash} />
    </>
  )
}

/** What Aztec showed of the input once it was sent. Either way it counts only once the epoch is proven and the tally is. */
export function Confirmation({ head }: { head: HeadStatus | undefined }) {
  const shown =
    head === 'head'
      ? "Aztec shows it as the slot's latest input"
      : head === 'superseded'
        ? 'A later input (for example a mask) follows it, and it still counts'
        : head === 'dropped'
          ? "Aztec shows it, but it does not extend the slot's latest usable input, so the tally will ignore it: cast again"
          : head === 'unseen'
            ? 'Aztec does not show it yet'
            : undefined
  return <span className="muted small">{shown ? `${shown}; c` : 'C'}onfirmed once proven.</span>
}
