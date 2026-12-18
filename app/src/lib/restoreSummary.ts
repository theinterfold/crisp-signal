import type { RestoreSummary } from './backup'

/**
 * What a restore tells the voter. E3 ids are 77-digit numbers nobody can read: a poll is "#N", its number on this board, and a key for a poll
 * this board does not list is only counted ("1 key from another board").
 */
export type PollNumbers = {
  /** E3 id (canonical decimal) to the poll's number on this board. */
  byE3Id: ReadonlyMap<string, bigint>
  /** The whole list of polls was read: a key whose id is missing is for another board. Otherwise it is just not known. */
  complete: boolean
}

export const pollNumbers = (polls: readonly { id: bigint; e3Id: bigint }[], complete: boolean): PollNumbers => ({
  byE3Id: new Map(polls.map((poll) => [poll.e3Id.toString(), poll.id])),
  complete,
})

/** "#3" for a poll of this board, `undefined` for any other. */
export const pollLabel = (e3Id: string, numbers: PollNumbers): string | undefined => {
  const id = numbers.byE3Id.get(e3Id)
  return id === undefined ? undefined : `#${id}`
}

const elsewhere = (numbers: PollNumbers) => (numbers.complete ? 'another board' : 'a poll that is not listed')

/** "poll #3" for the confirm dialogs; a poll of no known number is named as what it is. */
export const pollName = (e3Id: string, numbers: PollNumbers) => {
  const label = pollLabel(e3Id, numbers)
  return label ? `poll ${label}` : `a poll from ${elsewhere(numbers)}`
}

const list = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`)
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

export type RestoreNotice = { tone: 'info' | 'success' | 'warning' | 'error'; text: string }

/** The notice after a restore: the board's polls by number, whether each restored key is in its census, and a count of the rest. */
export function describeRestore(summary: RestoreSummary, registered: ReadonlyMap<string, boolean | undefined>, numbers: PollNumbers): RestoreNotice {
  const sorted = (ids: string[]) =>
    ids
      .filter((id) => numbers.byE3Id.has(id))
      .sort((a, b) => Number(numbers.byE3Id.get(a)! - numbers.byE3Id.get(b)!))
  const labels = (ids: string[]) => sorted(ids).map((id) => pollLabel(id, numbers)!)
  const away = (ids: string[]) => ids.filter((id) => !numbers.byE3Id.has(id)).length

  const brought = [...summary.restored, ...summary.replaced]
  const onBoard = sorted(brought)
  const parts: string[] = []
  let allGood = true

  if (onBoard.length) {
    const group = (status: boolean | undefined) => labels(onBoard.filter((id) => registered.get(id) === status))
    const [yes, no, unknown] = [group(true), group(false), group(undefined)]
    allGood = no.length === 0 && unknown.length === 0
    const status = allGood
      ? yes.length === 1
        ? 'registered'
        : yes.length === 2
          ? 'both registered'
          : 'all registered'
      : [yes.length ? `${list(yes)} registered` : '', no.length ? `${list(no)} not registered yet` : '', unknown.length ? `${list(unknown)} could not be checked` : '']
          .filter(Boolean)
          .join('; ')
    parts.push(`Restored ${list(labels(brought))} — ${status}.`)
  }
  if (away(brought)) parts.push(`${count(away(brought), 'key')} from ${elsewhere(numbers)}.`)

  const kept = [...labels(summary.conflicts), ...(away(summary.conflicts) ? [`${away(summary.conflicts)} from ${elsewhere(numbers)}`] : [])]
  if (kept.length) parts.push(`Kept this browser's key for ${list(kept)}.`)

  if (!parts.length) return { tone: 'info', text: 'Nothing to restore: this browser already holds everything in the file.' }
  return { tone: allGood && kept.length === 0 ? 'success' : 'warning', text: parts.join(' ') }
}
