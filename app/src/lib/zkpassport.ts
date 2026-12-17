import type { CompressedProofResult } from '@crisp-e3/aztec/passport'
import type { ProofResult } from '@zkpassport/sdk'
import { isHex } from 'viem'
import { IS_MAINNET } from '../config'
import { NationalityMode, type PollRules } from './polls'

/** The ZKPassport circuits release the Aztec contract verifies, from its packed `zkpassport_version` (three 16-bit numbers from bit 240). */
export function unpackCircuitsVersion(packed: bigint): string {
  const part = (shift: bigint) => (packed >> shift) & 0xffffn
  return `${part(240n)}.${part(224n)}.${part(208n)}`
}

/** The Aztec networks a ZKPassport proof can be bound to: the ones ZKPassport has a registry of certificate roots on. */
export type AztecNetwork = 'aztec' | 'aztec_testnet'

/**
 * The network to bind a proof to, or `undefined` to bind only the voter's account (the default). Binding the chain is a property of the
 * deployed verifier: ZKPassport's verifier since chain binding commits to `user_address` and `chain`, the one the Aztec CRISP contracts
 * deployed so far vendors commits to `user_address` alone, and a proof whose commitment covers a chain it does not know fails with
 * "param commitment mismatch". So the chain is bound only when the deployment is configured for it (`VITE_ZKPASSPORT_AZTEC_NETWORK`).
 */
export function aztecNetworkOf(configured?: string): AztecNetwork | undefined {
  if (configured === undefined) return undefined
  if (configured === 'aztec' || configured === 'aztec_testnet') return configured
  throw new Error(`VITE_ZKPASSPORT_AZTEC_NETWORK must be aztec or aztec_testnet, not "${configured}".`)
}

/**
 * The ZKPassport SDK's verifier migrates its CRS cache once per origin: it deletes the IndexedDB database `keyval-store` (unless
 * localStorage says the migration ran) before it first verifies. bb.js keeps the app's own SRS in that same database (idb-keyval) and holds
 * a connection to it that never closes, so the delete stays blocked, every later open of the database queues behind it, and the SDK's
 * verification (and with it the registration) hangs. This origin has nothing to migrate, so mark the migration as done before the SDK runs.
 */
const ZKPASSPORT_BB_CACHE_MARKER = ['__zkpassport_bb_version', 'v5'] as const
const keepBbCache = () => {
  try {
    localStorage.setItem(...ZKPASSPORT_BB_CACHE_MARKER)
  } catch {
    // No localStorage: the SDK skips the migration as well.
  }
}

/** What the phone does. */
export type PassportRequestEvents = {
  onScanned: () => void
  onProving: () => void
  onRejected: () => void
  onError: (message: string) => void
}

/** What the ZKPassport app returned, in the form registration consumes, with what is logged and reported when it does not fit. */
export type ProofSummary = {
  /** What registration needs of the result; the circuits version goes into the proof capsule. */
  result: CompressedProofResult & { version?: string }
  name: string | undefined
  version: string | undefined
}

/** `getProofData` of `@zkpassport/utils`: splits an outer proof's hex into its proof and public inputs. */
type ProofDataReader = (proof: string, publicInputs: number) => { publicInputs: string[] }

/** The nullifier types ZKPassport gives its mock (test) documents: `NON_SALTED_MOCK` and `SALTED_MOCK`. */
const MOCK_NULLIFIER_TYPES = [2, 3]

/** `outer_count_5` → 5: the number of subproofs the outer circuit aggregates. */
const subproofsOf = (name: string | undefined) => {
  const match = name?.match(/(\d+)$/)
  return match ? Number(match[1]) : undefined
}

/** The subproofs a registration's outer proof aggregates: disclosure of the bound data, plus one per age / nationality rule. */
export const registrationSubproofs = (rules: Pick<PollRules, 'minAge' | 'nationalityMode'>): 4 | 5 | 6 =>
  (4 + (rules.minAge > 0 ? 1 : 0) + (rules.nationalityMode !== NationalityMode.None ? 1 : 0)) as 4 | 5 | 6

/**
 * Picks the outer proof of a `compressed` result and checks it fits the poll. A proof the contract cannot verify is only found out
 * after minutes of proving on Aztec, so everything knowable from the result is checked here and reported with the proof's own
 * `name` and `version`.
 */
export function selectOuterProof(
  proofs: ProofResult[],
  expected: { subproofs: 4 | 5 | 6; circuitsVersion: string; allowMockDocuments: boolean },
  getProofData: ProofDataReader,
): ProofSummary {
  const seen = proofs.map((p) => `${p.name ?? '?'}@${p.version ?? '?'}`).join(', ') || 'none'
  console.info('ZKPassport returned proofs', proofs.map((p) => ({ name: p.name, version: p.version, index: p.index, total: p.total })))

  const outer = proofs.find((p) => p.name?.startsWith('outer'))
  if (!outer?.proof || !outer.vkeyHash) {
    throw new Error(`ZKPassport returned no compressed outer proof (proofs received: ${seen}). Update the ZKPassport app and try again.`)
  }
  const summary = { result: { proof: outer.proof, vkeyHash: outer.vkeyHash, version: outer.version }, name: outer.name, version: outer.version }

  const subproofs = subproofsOf(outer.name)
  if (subproofs !== undefined && subproofs !== expected.subproofs) {
    throw new Error(
      `ZKPassport returned the proof ${outer.name} (circuits ${outer.version ?? 'unknown'}), which aggregates ${subproofs} subproofs; ` +
        `this poll verifies ${expected.subproofs}-subproof proofs of circuits ${expected.circuitsVersion}.`,
    )
  }
  if (outer.version && outer.version !== expected.circuitsVersion) {
    throw new Error(
      `ZKPassport returned the proof ${outer.name} of circuits ${outer.version}, but this poll verifies circuits ${expected.circuitsVersion}. ` +
        'The ZKPassport app and the poll are on different circuit releases.',
    )
  }
  // The contract reads the nullifier type from the proof's public inputs (`K + 2` of `K + 6`) and refuses a mock one unless the round
  // accepts test documents ("nullifier type requires dev mode"), which is only found out after the transaction is simulated.
  const publicInputs = getProofData(outer.proof, expected.subproofs + 6).publicInputs
  const nullifierType = Number(BigInt(publicInputs[expected.subproofs + 2]))
  console.info('ZKPassport proof nullifier type', nullifierType)
  if (MOCK_NULLIFIER_TYPES.includes(nullifierType) && !expected.allowMockDocuments) {
    throw new Error(
      `The ZKPassport app returned a proof for a test (mock) document (nullifier type ${nullifierType}), but this poll accepts real documents only. ` +
        'Scan a real passport or ID card; if you did, check that the ZKPassport app is not in its developer or test mode.',
    )
  }
  return summary
}

export type PassportRequest = { url: string; qr: string; cancel: () => void }

type PassportRequestArgs = {
  domain: string
  /** The round's scope: the L1 program's `scopeOf(e3Id)`. */
  scope: string
  rules: Pick<PollRules, 'minAge' | 'allowMockDocuments' | 'nationalityMode' | 'countries'>
  validitySeconds: number
  purpose: string
  /** The voter's Aztec account: the proof is bound to it, and it sends `register`. */
  aztecAddress: string
  /** The Aztec network the proof is also bound to, for a contract whose verifier checks it; `undefined` binds the account only. */
  aztecNetwork?: AztecNetwork
  expected: { circuitsVersion: string }
  /** The `compressed` outer proof, checked to be of the shape the poll needs; `false` shows ZKPassport's error state. */
  onProof: (proof: ProofSummary) => boolean
}

/**
 * Opens a ZKPassport request for exactly what the contract verifies: its domain, the round's scope, the age floor, the nationality
 * rule, a document-bound identifier, mock documents only if the round allows them, and the voter's Aztec account (and the Aztec network, when the deployment binds it) the proof is bound to.
 */
export async function requestPassportProof(
  { domain, scope, rules, validitySeconds, purpose, aztecAddress, aztecNetwork, expected, onProof }: PassportRequestArgs,
  events: PassportRequestEvents,
): Promise<PassportRequest> {
  // Dev mode makes the SDK accept ZKPassport's mock documents, which anyone can generate. A mainnet build never asks for it, whatever
  // L1 data (a lying endpoint, a poll created before the board was fixed) says about the poll.
  if (IS_MAINNET && rules.allowMockDocuments) throw new Error('This poll accepts test documents, which this network never does. Do not register for it.')
  const devMode = !IS_MAINNET && rules.allowMockDocuments
  // The SDK and its prover dependencies are large; only voters who verify download them.
  keepBbCache()
  const [{ ZKPassport, NullifierType }, { getProofData }, qrcode] = await Promise.all([import('@zkpassport/sdk'), import('@zkpassport/utils'), import('qrcode')])
  const zkPassport = new ZKPassport(domain)
  let query = await zkPassport.request({
    name: 'CRISP Signal',
    purpose,
    scope,
    mode: 'compressed',
    devMode,
    validity: validitySeconds,
    uniqueIdentifierType: NullifierType.NON_SALTED,
  })

  if (rules.minAge > 0) query = query.gte('age', rules.minAge)
  // The verifier compares the committed list as given, so pass exactly the stored order.
  if (rules.nationalityMode === NationalityMode.In) query = query.in('nationality', rules.countries as never)
  if (rules.nationalityMode === NationalityMode.Out) query = query.out('nationality', rules.countries as never)

  if (!isHex(aztecAddress)) throw new Error('The Aztec address is not hex.')
  if (aztecNetwork !== undefined && aztecNetwork !== 'aztec' && aztecNetwork !== 'aztec_testnet') throw new Error(`Unknown Aztec network "${aztecNetwork}".`)
  const bound = query.bind('user_address', aztecAddress)
  const request = (aztecNetwork === undefined ? bound : bound.bind('chain', aztecNetwork)).done()

  request.onRequestReceived(events.onScanned)
  request.onGeneratingProof(events.onProving)
  request.onReject(events.onRejected)
  request.onError((error: unknown) => events.onError(typeof error === 'string' ? error : String(error)))
  request.onSuccess(({ proofs }) => {
    try {
      return onProof(selectOuterProof(proofs, { subproofs: registrationSubproofs(rules), circuitsVersion: expected.circuitsVersion, allowMockDocuments: rules.allowMockDocuments }, getProofData))
    } catch (error) {
      events.onError(error instanceof Error ? error.message : String(error))
      return false
    }
  })

  const qr = await qrcode.toDataURL(request.url, { margin: 1, width: 280, color: { dark: '#121718', light: '#ffffff' } })
  return { url: request.url, qr, cancel: () => zkPassport.cancelRequest(request.requestId) }
}
