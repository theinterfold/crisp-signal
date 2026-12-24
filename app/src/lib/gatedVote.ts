import type { AztecSession, CrispAztecGated, GatePass, ListGateSigner } from '@crisp-e3/aztec'
import type { Address, Hex } from 'viem'
import { privateKeyToAccount, sign } from 'viem/accounts'
import { ZKPASSPORT_AZTEC_NETWORK, ZKPASSPORT_DOMAIN } from '../config'
import { crispAztecProgramAbi } from './abi'
import { getSession, loadPassportSdk, loadSdk, slotKeys, transactionSession } from './aztec'
import { stagingCounterKey } from './backup'
import type { Voter } from './castInput'
import { ensureCircuits } from './circuits'
import { gatesConfig, pollRulesOf, type GatedPoll } from './gates'
import type { VoterList } from './members'
import { signerFor } from './membersVote'
import { loadPilotDeployment, pilotClient } from './pilot'
import { aztecNetworkOf, requestPassportProof, unpackCircuitsVersion, type PassportRequest, type PassportRequestEvents, type ProofSummary } from './zkpassport'

/*
 * Registering and voting in a poll with gates. The voter's slot is a key made in this browser for the one poll (`slotKeys`, as in ZKPassport polls,
 * so the same backup covers it). It signs ballots and staging passes, so no wallet is asked again after the registration.
 */

let clientPromise: Promise<CrispAztecGated> | undefined
function getGatedClient(): Promise<CrispAztecGated> {
  clientPromise ??= (async () => {
    const [sdk, session, { aztecContract }] = await Promise.all([loadSdk(), getSession(), loadPilotDeployment(gatesConfig().board)])
    return sdk.CrispAztecGated.connect(session, aztecContract)
  })()
  clientPromise.catch(() => (clientPromise = undefined))
  return clientPromise
}

/** The contract as another account sends to it. */
async function gatedClientOf(session: AztecSession): Promise<CrispAztecGated> {
  const [{ CrispAztecGated }, client] = await Promise.all([loadSdk(), getGatedClient()])
  return new CrispAztecGated(session, client.contract, client.interfold)
}

export const warmUpGatedVoting = (paramSet: number) => Promise.all([ensureCircuits(paramSet), getGatedClient()])

/** The holder of the poll's voting key. */
export function gatedVoter(e3Id: bigint, privateKey: Hex): Voter {
  const account = privateKeyToAccount(privateKey)
  return {
    config: gatesConfig(),
    serverKind: 'aztec-gated',
    client: getGatedClient,
    cast: async (session, args) => (await gatedClientOf(session)).cast(args),
    census: async () => (await getGatedClient()).getCensus(e3Id),
    own: account.address,
    votes: () => 1,
    signBallot: (typedData) => account.signTypedData(typedData),
    stagingSigner: (hash) => sign({ hash, privateKey, to: 'hex' }),
    counterKey: stagingCounterKey(e3Id),
  }
}

/**
 * Asks the ZKPassport app for the proof an ID gate takes: for this poll, bound to `account`, which must send the registration.
 */
export async function requestGateProof(
  poll: GatedPoll,
  session: AztecSession,
  title: string,
  onProof: (proof: ProofSummary) => void,
  events: PassportRequestEvents,
): Promise<PassportRequest> {
  const id = poll.gates.find((gate) => gate.kind === 'id')
  if (!id) throw new Error('This poll asks for no ID.')
  const [passport, scope] = await Promise.all([
    loadPassportSdk(),
    pilotClient.readContract({ address: poll.program, abi: crispAztecProgramAbi, functionName: 'scopeOf', args: [poll.e3Id] }),
  ])
  const settings = await passport.idGateSettings(session, id.gate.contractAddress)
  const rules = pollRulesOf(id.rules)
  if (rules.allowMockDocuments && !settings.allowMockDocuments) throw new Error('This poll accepts test documents, which its ID gate does not, so nobody can register.')
  return requestPassportProof(
    {
      domain: ZKPASSPORT_DOMAIN,
      scope,
      rules,
      validitySeconds: Number(settings.zkpassportValiditySeconds),
      purpose: `Check you are eligible to vote in "${title}"`,
      aztecAddress: session.address.toString(),
      aztecNetwork: aztecNetworkOf(ZKPASSPORT_AZTEC_NETWORK),
      expected: { circuitsVersion: unpackCircuitsVersion(settings.zkpassportCircuitVersion) },
      onProof: (proof) => {
        onProof(proof)
        return true
      },
    },
    events,
  )
}

/** The Aztec account one registration is sent from: fresh, and made before the proof that is bound to it is asked for. */
export const registrationSession = transactionSession

/** What a voter brings to the gates of a poll. */
export type GateKeys = {
  proof?: ProofSummary
  /** The voter list, already checked against the gate's root, and the listed wallet. */
  listed?: { list: VoterList; wallet: Address; sign: ListGateSigner['signTypedData'] }
}

async function passFor(gate: GatedPoll['gates'][number], { proof, listed }: GateKeys): Promise<GatePass> {
  switch (gate.kind) {
    case 'id': {
      if (!proof) throw new Error('This poll needs a ZKPassport proof.')
      const [{ idGatePass }, { registryArtifact }] = await Promise.all([loadPassportSdk(), import('./register')])
      return idGatePass(proof.result, await registryArtifact())
    }
    case 'list': {
      if (!listed) throw new Error('This poll needs a wallet on its voter list.')
      const { listGatePass } = await loadSdk()
      return listGatePass({ census: listed.list, voter: listed.wallet, signer: { signTypedData: signerFor(listed.wallet, listed.sign) } })
    }
    case 'unknown':
      throw new Error(gate.problem)
  }
}

/** Passes every gate of the poll in one transaction, which registers this browser's voting key for it. */
export async function registerInGatedPoll(poll: GatedPoll, session: AztecSession, keys: GateKeys): Promise<{ slot: Address; txHash: string }> {
  const passes = await Promise.all(poll.gates.map((gate) => passFor(gate, keys)))
  // Kept before anything is registered with it, so a crash cannot orphan a registration.
  const slot = slotKeys.address(slotKeys.getOrCreate(poll.e3Id))
  const contract = await gatedClientOf(session)
  const { txHash } = await contract.register({ e3Id: poll.e3Id, slot, gates: poll.gates.map(({ gate }) => gate), passes })
  return { slot, txHash }
}
