// The slot head a new input extends (`resolveHead` of `vote.ts`), driven through the exported `submitBallot` with the network replaced:
// Aztec's public logs, the CRISP server, and the browser's stores. Ported from the audit's proofs of concept (H-2, L-3).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bytesToHex, keccak256, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts'

const E3 = 7n
type Log = { e3Id: bigint; index: number; slot: Address; parentIndexPlusOne: number; encryptedVoteHash: Hex; origin: { txHash: string } }

const world = {
  /** `InputCommitted` logs on Aztec (public, unproven blocks included). */
  logs: [] as Log[],
  /** What the server has indexed: only inputs of PROVEN epochs (`state/previous-ciphertext`). */
  proven: new Map<string, { ciphertext: Uint8Array; index: number }>(),
  /** What the server serves by hash (`/availability/objects/{hash}`): the inputs it staged, proven or not. */
  staged: new Map<string, Uint8Array>(),
  /** Requests the CRISP server saw, in order. */
  serverSaw: [] as string[],
  /** The head the ballot was prepared to extend. */
  extended: undefined as Uint8Array | undefined,
}

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
})
vi.stubGlobal(
  'fetch',
  vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    const hash = /\/availability\/objects\/(0x[0-9a-f]+)/.exec(url)?.[1]
    world.serverSaw.push(`GET availability/objects/${hash}`)
    const bytes = hash ? world.staged.get(hash) : undefined
    return bytes ? new Response(bytes) : new Response('not found', { status: 404 })
  }),
)

const client = {
  logs: async () => world.logs,
  getRound: async () => ({ credits: 1n }),
  getCommitteeKey: async () => '0x01',
  isSlotRegistered: async () => true,
  getCensus: async () => ({ leaves: [1n, 2n], root: 1n }),
}

vi.mock('./chain', () => ({
  publicClient: { readContract: async () => ({ committeePublicKey: '0x01', paramSet: 4, e3Program: '0x0000000000000000000000000000000000000001' }) },
}))
vi.mock('./warmup', () => ({ warmUp: async () => {} }))
vi.mock('./circuits', () => ({ ensureCircuits: async () => {}, releaseBallotProver: async () => {} }))
vi.mock('./vkHashes', () => ({ readDeployedVkHashes: async () => ({ encryption: 1n, crisp: 1n }), assertDeployedForPreset: () => {} }))
vi.mock('./aztec', async () => {
  const sdk = await vi.importActual<typeof import('@crisp-e3/sdk')>('@crisp-e3/sdk')
  class CrispSDK {
    getRoundPublicKey = async () => new Uint8Array([1])
    getPreviousCiphertext = async (_e3Id: bigint, slot: Address) => {
      world.serverSaw.push(`state/previous-ciphertext ${slot.toLowerCase()}`)
      return world.proven.get(slot.toLowerCase())
    }
  }
  return {
    getClient: async () => client,
    loadDeployment: async () => ({ program: '0x0000000000000000000000000000000000000001' }),
    loadServerConfig: async () => ({ staging_max_requests: 16, signer: '0x0000000000000000000000000000000000000002' }),
    invalidateLogs: () => {},
    createTransactionAccount: async () => {
      throw new Error('not reached')
    },
    slotKeys: {
      get: () => store.get('slot-key') as Hex | undefined,
      address: (key: Hex) => privateKeyToAddress(key),
    },
    loadSdk: async () => ({}),
    loadCrispSdk: async () => ({
      // The real head rule of `@crisp-e3/sdk`.
      slotHeadIndex: sdk.slotHeadIndex,
      CrispSDK,
      getRoundBfvParams: async () => ({}),
      isCommitteeKeyAuthentic: () => true,
      getZeroVote: (n: number) => Array.from({ length: n }, () => 0),
      // The ballot is prepared (encrypted) right after the head is resolved: stop there, nothing later matters here.
      prepareBallot: async (inputs: { previousCiphertext?: Uint8Array }) => {
        world.extended = inputs.previousCiphertext
        world.serverSaw.push('(ballot prepared: staging would follow)')
        throw new Error('STOP: head resolved')
      },
    }),
  }
})

const { staleCiphertexts, submitBallot } = await import('./vote')
const { ciphertexts } = await import('./ciphertexts')

const victimKey = generatePrivateKey()
const victim = privateKeyToAddress(victimKey)
const input = (index: number, slot: Address, parent: number | undefined, bytes: Uint8Array): Log => ({
  e3Id: E3,
  index,
  slot,
  parentIndexPlusOne: parent === undefined ? 0 : parent + 1,
  encryptedVoteHash: keccak256(bytesToHex(bytes)),
  origin: { txHash: `0x${index}` },
})
const vote = (slot: Address, kind: 'vote' | 'mask') =>
  submitBallot({ e3Id: E3, slot, numOptions: 2, ballot: kind === 'vote' ? { kind: 'vote', option: 0 } : { kind: 'mask' }, onProgress: () => {} })
const asVoter = (key: Hex) => {
  store.clear()
  store.set('slot-key', key)
}

const maskBytes = new Uint8Array([9, 9, 9])
const maskHash = keccak256(bytesToHex(maskBytes))

beforeEach(async () => {
  asVoter(victimKey)
  world.logs = []
  world.proven.clear()
  world.staged.clear()
  world.serverSaw = []
  world.extended = undefined
  await ciphertexts.clear(E3)
})

describe('a mask on another voter\'s slot does not lock its owner out', () => {
  it('the owner extends the mask as soon as the server serves it by hash, before Aztec proves the epoch', async () => {
    world.logs = [input(0, victim, undefined, maskBytes)]
    world.staged.set(maskHash, maskBytes)

    await expect(vote(victim, 'vote')).rejects.toThrow('STOP: head resolved')
    expect(world.extended).toEqual(maskBytes)
    expect(world.serverSaw).toEqual([`GET availability/objects/${maskHash}`, '(ballot prepared: staging would follow)'])
  })

  it('refuses bytes whose hash is not the one Aztec shows, and never extends them', async () => {
    world.logs = [input(0, victim, undefined, maskBytes)]
    world.staged.set(maskHash, new Uint8Array([6, 6, 6]))

    await expect(vote(victim, 'vote')).rejects.toThrow(/CRISP server cannot serve it yet/)
    expect(world.extended).toBeUndefined()
  })

  it('falls back to the proven head while the server serves no staged bytes by hash', async () => {
    world.logs = [input(0, victim, undefined, maskBytes)]
    world.proven.set(victim.toLowerCase(), { ciphertext: maskBytes, index: 0 })

    await expect(vote(victim, 'vote')).rejects.toThrow('STOP: head resolved')
    expect(world.extended).toEqual(maskBytes)
  })

  it('says to try later when neither the server nor this browser has the head', async () => {
    world.logs = [input(0, victim, undefined, maskBytes)]
    await expect(vote(victim, 'vote')).rejects.toThrow(/Try again in a moment/)
  })
})

describe('a re-vote and a mask make the same requests', () => {
  it('both ask for the head by its hash, whether or not this browser holds it', async () => {
    const first = new Uint8Array([1, 2, 3])
    const firstHash = keccak256(bytesToHex(first))
    world.logs = [input(0, victim, undefined, first)]
    world.staged.set(firstHash, first)

    // The owner re-votes with the head's bytes in this browser.
    await ciphertexts.set(E3, victim, first)
    await expect(vote(victim, 'vote')).rejects.toThrow('STOP: head resolved')
    const revote = world.serverSaw
    world.serverSaw = []

    // Another voter masks the same slot with nothing of it in their browser.
    await ciphertexts.clear(E3)
    asVoter(generatePrivateKey())
    await expect(vote(victim, 'mask')).rejects.toThrow('STOP: head resolved')

    expect(revote).toEqual([`GET availability/objects/${firstHash}`, '(ballot prepared: staging would follow)'])
    expect(world.serverSaw).toEqual(revote)
  })

  it('makes the same requests when the hash route fails: the proven head is asked for whatever this browser holds', async () => {
    const first = new Uint8Array([1, 2, 3])
    const firstHash = keccak256(bytesToHex(first))
    world.logs = [input(0, victim, undefined, first)]
    // The route answers 404 (the server chooses what to fail).
    const requests = () => world.serverSaw.filter((r) => !r.startsWith('('))

    // The owner holds the bytes: they are used, but the proven head was asked for first all the same.
    await ciphertexts.set(E3, victim, first)
    await expect(vote(victim, 'vote')).rejects.toThrow('STOP: head resolved')
    expect(world.extended).toEqual(first)
    const owner = requests()
    world.serverSaw = []

    // Another voter holds nothing: nothing can be extended, after the very same two requests.
    await ciphertexts.clear(E3)
    asVoter(generatePrivateKey())
    await expect(vote(victim, 'mask')).rejects.toThrow(/Try again in a moment/)

    expect(owner).toEqual([`GET availability/objects/${firstHash}`, `state/previous-ciphertext ${victim.toLowerCase()}`])
    expect(requests()).toEqual(owner)
  })

  it('uses whichever copy matches the hash: the proven head when this browser has none, this browser\'s when the server has none', async () => {
    world.logs = [input(0, victim, undefined, maskBytes)]
    world.proven.set(victim.toLowerCase(), { ciphertext: maskBytes, index: 0 })
    await expect(vote(victim, 'vote')).rejects.toThrow('STOP: head resolved')
    expect(world.extended).toEqual(maskBytes)

    world.proven.clear()
    world.extended = undefined
    await ciphertexts.set(E3, victim, maskBytes)
    await expect(vote(victim, 'vote')).rejects.toThrow('STOP: head resolved')
    expect(world.extended).toEqual(maskBytes)
  })

  it('does not use bytes this browser kept for another slot', async () => {
    world.logs = [input(0, victim, undefined, maskBytes)]
    await ciphertexts.set(E3, privateKeyToAddress(generatePrivateKey()), maskBytes)
    await expect(vote(victim, 'vote')).rejects.toThrow(/Try again in a moment/)
  })
})

describe('what a finished cast may drop from the kept ciphertexts', () => {
  const [a, b, c] = ['0xaa', '0xbb', '0xcc'].map((h) => h.padEnd(66, '0') as Hex)

  it('drops the parent it extended once it is the head, and the attempts that lost the race', () => {
    expect(staleCiphertexts({ attempted: new Set([a, b]), sent: b, parent: c, head: 'head' }).sort()).toEqual([a, c].sort())
  })

  it('drops only itself when superseded, never a newer head (the other tab\'s ciphertext is not named)', () => {
    expect(staleCiphertexts({ attempted: new Set([a]), sent: a, parent: c, head: 'superseded' })).toEqual([a])
  })

  it('drops nothing about the parent while the input is not yet seen', () => {
    expect(staleCiphertexts({ attempted: new Set([a]), sent: a, parent: c, head: 'unseen' })).toEqual([])
  })

  it('has no parent to drop for the first input of a slot', () => {
    expect(staleCiphertexts({ attempted: new Set([a]), sent: a, parent: undefined, head: 'head' })).toEqual([])
  })
})
