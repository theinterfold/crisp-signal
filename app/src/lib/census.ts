import type { Address } from 'viem'

/** How long a restore waits for the census: a node that hangs must not stall it. */
export const CENSUS_CHECK_TIMEOUT_MS = 10_000

/**
 * Which of `slots` are among the census `members`, or `undefined` when they cannot be read within `timeoutMs`: the answer is a courtesy to a
 * voter restoring a backup, never a gate, so a failure or a hang is "could not be checked". (The abandoned read is not cancelled.)
 */
export async function registeredIn(
  loadMembers: () => Promise<readonly Address[]>,
  slots: readonly Address[],
  timeoutMs = CENSUS_CHECK_TIMEOUT_MS,
): Promise<boolean[] | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs)
  })
  try {
    const census = new Set((await Promise.race([loadMembers(), late])).map((member) => member.toLowerCase()))
    return slots.map((slot) => census.has(slot.toLowerCase()))
  } catch (e) {
    console.warn('Could not check the census', e)
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
