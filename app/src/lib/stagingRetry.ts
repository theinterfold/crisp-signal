/**
 * What to do with the CRISP server's refusals of a staging pass (`staging_pass.rs`), mirroring `stageWithNextPass` of `@crisp-e3/aztec`:
 * only a spent tag costs a counter, and a refusal that came before anything was spent is answered with the same counter.
 *
 * | refusal                         | status | spent | next                                                        |
 * | `…already used`                 | 400    | yes   | prove with the next counter                                 |
 * | `…root this round has not had`  | 400    | no    | send the same pass every 5 s for 3 minutes                  |
 * | `…root … has superseded…`       | 400    | no    | refetch the census, prove again with the SAME counter, 3×   |
 * | `…too many staging passes…`     | 429    | no    | send the same pass after a pause of 5 s doubling to 60 s    |
 */
export const TAG_USED = 'The staging pass was already used'
export const UNKNOWN_ROOT = 'The staging pass names a census root this round has not had'
export const STALE_ROOT = 'The staging pass names a census root this round has superseded'

export const ROOT_WAIT_MS = 3 * 60_000
export const ROOT_RETRY_MS = 5_000
export const RATE_WAIT_MS = 5 * 60_000
export const RATE_START_MS = 5_000
export const RATE_MAX_MS = 60_000
/** Each re-proof is a proof: a census that keeps moving is not a race to run. */
export const STALE_RETRIES = 3

export type Refusal = 'tag-used' | 'unknown-root' | 'stale-root' | 'rate-limited' | 'other'

/** The server's failure reads `CRISP server input staging failed (<status>): <body>` (`stageInput` of `@crisp-e3/aztec`). */
export function classifyRefusal(error: unknown): Refusal {
  const message = error instanceof Error ? error.message : ''
  const status = /failed \((\d{3})\b/.exec(message)?.[1]
  if (status === '429') return 'rate-limited'
  if (status !== undefined && status !== '400') return 'other'
  if (message.includes(TAG_USED)) return 'tag-used'
  if (message.includes(STALE_ROOT)) return 'stale-root'
  if (message.includes(UNKNOWN_ROOT)) return 'unknown-root'
  return 'other'
}

export type StageWithRetries<Pass, Attestation> = {
  /** Takes the next counter (and records it as used); throws once the voter is out of passes. */
  takeCounter: () => number
  prove: (counter: number) => Promise<Pass>
  stage: (pass: Pass) => Promise<Attestation>
  /** Replaces what `prove` proves against with the newest census, after the server named the pass's root superseded. */
  refresh: () => Promise<void>
  /** Called before each wait, with what is being waited for. */
  onWait?: (reason: 'registrations' | 'rate-limit') => void
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export async function stageWithRetries<Pass, Attestation>(args: StageWithRetries<Pass, Attestation>): Promise<{ attestation: Attestation; counter: number }> {
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = args.now ?? Date.now
  let counter = args.takeCounter()
  let pass = await args.prove(counter)
  let rootDeadline: number | undefined
  let rateDeadline: number | undefined
  let ratePause = RATE_START_MS
  let reproved = 0
  // The earliest window still open: a pass is never sent, nor waited for, past any of them.
  const limit = () => Math.min(rootDeadline ?? Infinity, rateDeadline ?? Infinity)
  const pause = async (error: unknown, ms: number, reason: 'registrations' | 'rate-limit') => {
    if (now() >= limit()) throw error
    args.onWait?.(reason)
    await sleep(Math.min(ms, limit() - now()))
    if (now() >= limit()) throw error
  }
  for (;;) {
    try {
      return { attestation: await args.stage(pass), counter }
    } catch (error) {
      switch (classifyRefusal(error)) {
        case 'tag-used':
          counter = args.takeCounter()
          pass = await args.prove(counter)
          rootDeadline = rateDeadline = undefined
          ratePause = RATE_START_MS
          reproved = 0
          break
        case 'stale-root':
          if (reproved >= STALE_RETRIES || now() >= limit()) throw error
          reproved++
          await args.refresh()
          pass = await args.prove(counter)
          // The refresh and the proof take time: a window that closed meanwhile closes the send too.
          if (now() >= limit()) throw error
          break
        case 'unknown-root':
          rootDeadline ??= now() + ROOT_WAIT_MS
          await pause(error, ROOT_RETRY_MS, 'registrations')
          break
        case 'rate-limited':
          rateDeadline ??= now() + RATE_WAIT_MS
          await pause(error, ratePause, 'rate-limit')
          ratePause = Math.min(ratePause * 2, RATE_MAX_MS)
          break
        default:
          throw error
      }
    }
  }
}

/**
 * `cast` is refused (or its transaction dropped) when its parent is no longer the slot's head: something else landed on the slot
 * between reading the head and the transaction (`last seen input is not the slot head` of `CrispAztec`, the guard `cast` carries; `parent is not the slot head` before it). The head is read again, the ballot is
 * proved again with the new parent, and it is sent again, at most `LOST_RACE_ATTEMPTS` times in all.
 */
export const LOST_RACE_ATTEMPTS = 3
const NOT_HEAD = ['parent is not the slot head', 'last seen input is not the slot head']

/**
 * Whether a failed `cast` lost the race for the slot. A simulation that hits the contract's assert says `last seen input is not the slot head`. A
 * transaction that was sent and reverted on-chain is reported by aztec.js as `Transaction <hash> reverted: reverted. Reason: unknown`, and
 * a dropped one says nothing about why: neither names the cause, so they count only when the head has moved since the ballot was prepared.
 */
export function lostRace(error: unknown, headMoved: boolean): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (NOT_HEAD.some((text) => message.includes(text))) return true
  return headMoved && /dropped|reverted/i.test(message)
}

export const LOST_RACE_GIVE_UP =
  'Other inputs kept landing on this slot first, so the ballot was never the slot\'s latest and was not counted. Nothing of yours changed on-chain; try again in a few minutes.'

/** Retries `attempt` while it loses the race for the slot, up to `attempts` times; `headMoved` tells a dropped transaction's cause. */
export async function retryLostRace<T>(
  attempt: (n: number) => Promise<T>,
  headMoved: () => Promise<boolean>,
  attempts = LOST_RACE_ATTEMPTS,
  onRetry?: (n: number) => void,
): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await attempt(n)
    } catch (error) {
      let lost = false
      try {
        lost = lostRace(error, await headMoved())
      } catch {
        lost = lostRace(error, false)
      }
      if (!lost) throw error
      if (n >= attempts) throw new Error(LOST_RACE_GIVE_UP, { cause: error })
      onRetry?.(n)
    }
  }
}

/** The slot's log of the input with this ciphertext, if it is there: a `cast` reported dropped or reverted that landed after all. */
export function findLanded<T extends { encryptedVoteHash: string }>(logs: readonly T[], encryptedVoteHash: string): T | undefined {
  return logs.find((log) => log.encryptedVoteHash.toLowerCase() === encryptedVoteHash.toLowerCase())
}
