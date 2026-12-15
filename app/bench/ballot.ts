/*
 * Browser benchmark of one Aztec-poll ballot: encrypt, prove the two base circuits, verify them, and prove a staging pass.
 * Open /bench/?preset=secure-8192 (or insecure-64) under `vite` or `vite preview`; the harness (bench/run.mjs) reads `window.__bench`.
 */
import type { PreparedBallot } from '@crisp-e3/sdk'
import { keccak256, toHex } from 'viem'
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts'

const params = new URLSearchParams(location.search)
const PRESETS = ['secure-8192', 'insecure-64'] as const
type Preset = (typeof PRESETS)[number]
const requested = params.get('preset') ?? 'secure-8192'
const kind = params.get('kind') ?? 'vote'
const threads = Number(params.get('threads') ?? 0)
// bb.js sizes its thread pool from `navigator.hardwareConcurrency`. The published SDK offers no way to change that, so `?threads=N` only has an effect
// when its `Barretenberg.new({ skipSrsInit: true })` call in node_modules/@crisp-e3/sdk/dist/index.js is patched to also pass
// `threads: globalThis.__BB_THREADS` (how the thread rows of the README were measured).
if (threads > 0) (globalThis as unknown as { __BB_THREADS: number }).__BB_THREADS = threads
const logEl = document.getElementById('log')!
const result: Record<string, unknown> = { threads, events: [] as { n: string; t: number }[], preset: requested, kind, crossOriginIsolated, userAgent: navigator.userAgent, stages: {} as Record<string, number> }
;(window as unknown as { __bench: unknown }).__bench = result
const stages = result.stages as Record<string, number>
const log = (line: string) => {
  console.log(line)
  logEl.textContent += `\n${line}`
}
const ev = (n: string) => (result.events as { n: string; t: number }[]).push({ n, t: Date.now() })
const mark = (name: string, since: number) => {
  stages[name] = Math.round(performance.now() - since)
  log(`${name}: ${stages[name]} ms`)
  report({ stage: name, ms: stages[name] })
}

/** Where a device without Playwright (the iOS simulator's Safari) reports to: `?report=http://localhost:5182/`. */
const report = (body: unknown) => {
  const url = params.get('report')
  if (url) void fetch(url, { method: 'POST', body: JSON.stringify(body), mode: 'cors' }).catch(() => {})
}

const phase = async (name: string, holdMs = 3000) => {
  ;(window as unknown as { __phase: string }).__phase = name
  report({ phase: name })
  await new Promise((resolve) => setTimeout(resolve, holdMs))
}

async function main() {
  // A typo must not measure the other circuits under the requested name; the error reaches the runner through `window.__bench` like any other.
  if (!PRESETS.includes(requested as Preset)) throw new Error(`Unknown preset "${requested}": use ${PRESETS.join(' or ')}`)
  const preset = requested as Preset
  const sdk = await import('@crisp-e3/sdk')
  const aztec = await import('@crisp-e3/aztec')
  let t = performance.now()
  const { loadCircuits } = preset === 'secure-8192' ? await import('@crisp-e3/sdk/secure-8192') : await import('@crisp-e3/sdk/insecure-64')
  sdk.setCircuits(await loadCircuits())
  mark('load_circuits', t)

  const key = generatePrivateKey()
  const account = privateKeyToAccount(key)
  const slot = account.address
  const credits = 1n
  const numOptions = 3
  const leaves = [1000n, 1001n, sdk.hashLeaf(slot, credits), 1003n, 1004n]
  const tree = sdk.generateMerkleTree(leaves)
  const census = { leaves, root: tree.root ?? 0n, tree }

  ev('circuits_loaded')
  t = performance.now()
  const { publicKey } = sdk.generateBFVKeys()
  mark('keygen', t)

  const runs = Number(params.get('runs') ?? 1)
  let prepared!: PreparedBallot
  for (let run = 1; run <= runs; run++) {
    const suffix = run === 1 ? '' : `_run${run}`
    ev('encrypt_start')
    t = performance.now()
    const isMask = kind === 'mask'
    const zero = sdk.getZeroVote(numOptions)
    prepared = await sdk.prepareBallot({
      censusMode: 'merkle',
      publicKey,
      slotAddress: slot,
      isMaskVote: isMask,
      numOptions,
      vote: isMask ? zero : zero.map((_, i) => (i === 0 ? 1 : 0)),
      merkleLeaves: leaves,
      balance: credits,
    })
    mark('encrypt' + suffix, t)
    ev('encrypt_done')
    result.ciphertextBytes = prepared.encryptedVote.length

    const digest = keccak256(toHex(`bench-${Math.random()}`))
    const signature = await sign({ hash: digest, privateKey: key, to: 'hex' })
    t = performance.now()
    ev('prove_start')
    const events: string[] = []
    const options = {
      onProgress: ({ stage }: { stage: string }) => {
        ev('stage:' + stage)
        events.push(`${stage}@${Math.round(performance.now() - t)}`)
        log(`progress ${stage} at ${Math.round(performance.now() - t)} ms`)
      },
    }
    const proven = isMask
      ? await sdk.finishMaskBaseProofs(prepared, digest, options as never)
      : await sdk.finishBallotBaseProofs(prepared, digest, signature, options as never)
    mark('prove_base' + suffix, t)
    ev('prove_done')
    result.progress = events
    result.fields = {
      encryption: [proven.encryption.vkFields.length, proven.encryption.proofFields.length, proven.encryption.publicInputs.length],
      crisp: [proven.crisp.vkFields.length, proven.crisp.proofFields.length, proven.crisp.publicInputs.length],
    }
    result.vkHashes = { encryption: proven.encryption.vkHash, crisp: proven.crisp.vkHash }

    // Idle before the next engine starts: what is still held now is what the Aztec transaction proof would run on top of.
    await phase('proved')
    ev('verify_start')
    t = performance.now()
    result.verified = await sdk.verifyBaseProofs(proven)
    mark('verify_base' + suffix, t)
    ev('verify_done')
  }
  // What the proving instance keeps once it is idle (the runner samples the browser's memory at each phase).
  sdk.destroyBBApi()
  ev('destroyed')
  await phase('destroyed')

  if (params.get('pass') !== '0') {
    ev('pass_start')
    t = performance.now()
    const stagingPass = await aztec.buildStagingPass({
      signer: (hash) => sign({ hash, privateKey: key, to: 'hex' }),
      census,
      credits,
      request: {
        l1ChainId: 11155111,
        program: '0x0000000000000000000000000000000000000001',
        e3Id: (1n << 100n) + 5n,
        ciphertextCommitment: prepared.ctCommitment as `0x${string}`,
        slot,
        parentIndexPlusOne: 0,
      },
      maxRequests: 16,
      counter: 0,
    })
    await aztec.destroyStagingPassProver()
    mark('staging_pass', t)
    ev('pass_done')
    result.stagingPassBytes = (stagingPass.proof.length - 2) / 2
  }
  result.done = true
  report({ result })
  log('DONE ' + JSON.stringify(result))
}

main().catch((error) => {
  result.error = String(error?.stack ?? error)
  result.done = true
  report({ result })
  log('ERROR ' + result.error)
})
