import type { Gate } from '@crisp-e3/aztec'
import type { IdRules } from '@crisp-e3/aztec/passport'
import { hexToString, numberToHex, stringToHex, type Hex } from 'viem'
import { GATES, type GatesConfig } from '../config'
import { crispSignalGatedAbi } from './abi'
import { loadPassportSdk, loadSdk } from './aztec'
import { errorMessage } from './format'
import type { VoterList, VoterListRef } from './members'
import { loadPilotPoll, pilotClient, type PilotPoll } from './pilot'
import type { PollRules } from './polls'

/*
 * Polls with gates, a testnet pilot: a poll of `CrispSignalGated` names 1 to 4 gates, Aztec contracts that decide who may vote. A voter
 * passes all of them once, to register a voting key made for the poll, and votes with that key.
 *
 * A poll can name any contract, so the site tells voters only what it knows of gates at the addresses it is configured with, and
 * registers nobody in a poll with another one. To support a kind of gate:
 *   1. its address in `config.ts`, and its kind below: what it lets in, read from the gate's `config` and `data`;
 *   2. how the page describes it (`components/GateRules.tsx`);
 *   3. how a voter passes it: a `GatePass` of `@crisp-e3/aztec` (`gatedVote.ts`), and what the voter has to do for it
 *      (`components/GateRegistration.tsx`).
 */

export function gatesConfig(): GatesConfig {
  if (!GATES) throw new Error('This site has no polls with gates.')
  return GATES
}

export type KnownGate =
  /** A document with ZKPassport that meets `rules`. */
  | { kind: 'id'; rules: IdRules }
  /** A wallet on a voter list. */
  | { kind: 'list'; list: VoterListRef }
  /** `problem`: why the site cannot say who it lets in. */
  | { kind: 'unknown'; problem: string }
export type PollGate = KnownGate & { gate: Gate }

/** What a gate lets in. What is announced (`data`) is believed only if it gives the setting the gate checks (`config`). */
export async function describeGate(gate: Gate, { idGate, listGate }: Pick<GatesConfig, 'idGate' | 'listGate'>): Promise<PollGate> {
  try {
    if (BigInt(gate.contractAddress) === BigInt(idGate)) return { kind: 'id', gate, rules: await (await loadPassportSdk()).idGateRules(gate) }
    if (BigInt(gate.contractAddress) === BigInt(listGate)) {
      const expected = await (await loadSdk()).listGate(gate.contractAddress, { root: gate.config }, gate.data)
      if (gate.selector !== expected.selector) throw new Error('It does not call the check of the voter-list gate.')
      // The list itself is checked against the root when it is loaded (`loadVoterList`).
      return { kind: 'list', gate, list: { censusCid: hexToString(gate.data), censusRoot: gate.config } }
    }
    return { kind: 'unknown', gate, problem: `This site does not know the gate at ${gate.contractAddress}.` }
  } catch (error) {
    return { kind: 'unknown', gate, problem: errorMessage(error) }
  }
}

/** The gates of a poll for people who pass both checks, as the board takes them. */
export async function idAndListGates(rules: IdRules, list: VoterList, censusCid: string): Promise<(Omit<Gate, 'config'> & { config: Hex })[]> {
  const { idGate, listGate } = gatesConfig()
  const [sdk, passport] = await Promise.all([loadSdk(), loadPassportSdk()])
  const gates = await Promise.all([passport.idGate(idGate, rules), sdk.listGate(listGate, list, stringToHex(censusCid))])
  return gates.map((gate) => ({ ...gate, config: numberToHex(gate.config, { size: 32 }) }))
}

/** The rules of an ID gate as the pages and the ZKPassport request take them. */
export const pollRulesOf = (rules: IdRules): Omit<PollRules, 'nationalityCommitment'> => ({
  minAge: Number(rules.minAge),
  allowMockDocuments: rules.allowMockDocuments,
  nationalityMode: rules.nationalityMode,
  countries: rules.countries,
})

export type GatedPoll = PilotPoll & { gates: PollGate[] }

export async function loadGatedPoll(id: bigint): Promise<GatedPoll> {
  const config = gatesConfig()
  const record = await pilotClient.readContract({ address: config.board, abi: crispSignalGatedAbi, functionName: 'getPoll', args: [id] })
  const poll = await loadPilotPoll('gated', config.board, id, record)
  const { gates } = (await loadSdk()).decodeGatedParams(poll.customParams)
  return { ...poll, gates: await Promise.all(gates.map((gate) => describeGate(gate, config))) }
}
