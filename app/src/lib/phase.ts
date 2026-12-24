import { E3Stage } from './abi'
import type { AztecStatus, Poll } from './polls'

/** What a poll's phase is read from; voter-list polls have it too (`members.ts`). */
type PhaseFacts = Pick<Poll, 'stage' | 'opensAt' | 'closesAt' | 'rootSubmitted' | 'numInputs'> & { aztec?: Pick<AztecStatus, 'keyPublished' | 'closed' | 'inputs'> }

export type Phase = 'preparing' | 'scheduled' | 'open' | 'tallying' | 'decrypting' | 'final' | 'failed' | 'stalled' | 'no-ballots'

/**
 * Voting has closed and no ballot was cast: Ethereum says the input root was delivered with no inputs, or (before the root
 * arrives) Aztec says the round is closed with no inputs. Nothing is then tallied or decrypted.
 */
export function hasNoBallots(
  poll: Omit<PhaseFacts, 'opensAt'>,
  now = Date.now() / 1000,
): boolean {
  if (now < poll.closesAt) return false
  if (poll.rootSubmitted && poll.numInputs === 0) return true
  // A failed E3 is only called empty when the root says so: it may have failed for another reason.
  return poll.stage === E3Stage.KeyPublished && poll.aztec?.keyPublished === true && poll.aztec.closed && poll.aztec.inputs === 0
}

export function phaseOf(
  poll: PhaseFacts,
  now = Date.now() / 1000,
): Phase {
  switch (poll.stage) {
    case E3Stage.Failed:
      // With nothing to compute the E3 times out after the compute window: that is not a failure of the poll.
      return hasNoBallots(poll, now) ? 'no-ballots' : 'failed'
    case E3Stage.Complete:
      return 'final'
    case E3Stage.CiphertextReady:
      return 'decrypting'
    case E3Stage.KeyPublished:
      if (now < poll.opensAt) return 'scheduled'
      if (now >= poll.closesAt) return hasNoBallots(poll, now) ? 'no-ballots' : 'tallying'
      // Ballots need the committee key on Aztec too, which a keeper relays after Interfold publishes it.
      return poll.aztec && !poll.aztec.keyPublished ? 'preparing' : 'open'
    default:
      // The committee never published a key before the window closed: no ballot can be cast.
      return now < poll.closesAt ? 'preparing' : 'stalled'
  }
}
