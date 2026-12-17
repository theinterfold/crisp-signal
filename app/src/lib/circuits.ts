import type { CircuitBundle, CircuitPreset } from '@crisp-e3/sdk'
import { PARAM_SET } from '../config'
import { loadCrispSdk } from './aztec'

/*
 * A ballot is proved with the circuits of the BFV parameter set its poll names (`E3.paramSet`, which Interfold binds to the committee's
 * key): a ballot proved with another preset's circuits is rejected by `cast`, which pins one pair of verification keys per deployment.
 *
 *   paramSet 4  insecure-64   Sepolia's ciphernodes. Proves in about 12 s in a browser.
 *   paramSet 3  secure-8192   production. Proves in about 25 to 40 s on a desktop browser and needs 6 to 8 GB of memory (`bench/`), more
 *                             than a phone's or tablet's browser has: those polls are voted on a computer, in a desktop browser.
 */
const CIRCUITS: Readonly<Record<number, { preset: CircuitPreset; load: () => Promise<{ loadCircuits: () => Promise<CircuitBundle> }> }>> = {
  4: { preset: 'insecure-64', load: () => import('@crisp-e3/sdk/insecure-64') },
  3: { preset: 'secure-8192', load: () => import('@crisp-e3/sdk/secure-8192') },
}
let loading: { preset: CircuitPreset; done: Promise<void> } | undefined

/** The preset a poll of this parameter set is proved with, or undefined when this app has no circuits for it. */
export const presetOf = (paramSet: number): CircuitPreset | undefined => CIRCUITS[paramSet]?.preset

/** The part of the browser the large preset's fit depends on. */
export type Device = {
  /** A phone or tablet browser (including one asking for the desktop site): its tab is stopped long before the secure-8192 prover's several GB. */
  mobile: boolean
  /** `navigator.deviceMemory` in GB (Chromium only, 8 means "8 or more"); undefined when the browser does not say. */
  memoryGb?: number
}

/** Memory (GB) a desktop browser needs for secure-8192: 5.8 GiB peak in Chrome, 7.5 GiB in Safari (`bench/`). */
const SECURE_MIN_MEMORY_GB = 8

export function currentDevice(): Device {
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile?: boolean } }
  // iPadOS reports a Mac user agent; a Mac has no touch screen.
  const touchMac = /Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1
  // A browser told to "request the desktop site" drops the phone's user agent but keeps its primary input: a finger, not a mouse or trackpad.
  // Windows touch laptops and tablets can report a coarse primary pointer and have the memory: the signal is not used there. A phone
  // asking for the desktop site presents `X11; Linux` (Android) or `Macintosh` with touch (iOS), never `Windows NT`.
  const touchOnly = !/Windows NT/.test(nav.userAgent) && typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
  return {
    // Any one signal is enough: Chromium on an Android tablet reports `userAgentData.mobile === false` with an `Android` user agent.
    mobile: nav.userAgentData?.mobile === true || /iPhone|iPad|iPod|Android/.test(nav.userAgent) || touchMac || touchOnly,
    memoryGb: nav.deviceMemory,
  }
}

/** A reason a ballot cannot be made here, in words for the voter. */
export type BallotBlocker = { message: string }

/**
 * Why a ballot of this parameter set cannot be made in this browser, or undefined when it can. Checked before anything is registered or
 * proved, so a voter is not sent through minutes of proving that cannot finish.
 *
 * A build serves one network, whose ciphernodes run one parameter set (`PARAM_SET`): a poll of another set is refused, so a mainnet build
 * never encrypts under insecure-64 and a testnet build never under the production set, whatever circuits the app holds.
 */
export function ballotBlocker(paramSet: number, device: Device = currentDevice(), networkParamSet: number = PARAM_SET): BallotBlocker | undefined {
  const preset = presetOf(paramSet)
  if (!preset) return { message: `This poll uses parameter set ${paramSet}, which this app has no circuits for.` }
  if (paramSet !== networkParamSet) {
    return { message: `This poll uses parameter set ${paramSet}, but this site's network runs set ${networkParamSet}, so it does not take ballots for it.` }
  }
  if (preset !== 'secure-8192') return undefined
  const need = `Voting on this poll needs a desktop browser: its ballots need 6 to 8 GB of memory to prove`
  if (device.mobile) {
    return { message: `${need}, more than a phone's or tablet's browser has. Open this page in a desktop browser, such as Chrome or Safari on a computer.` }
  }
  if (device.memoryGb !== undefined && device.memoryGb < SECURE_MIN_MEMORY_GB) {
    return { message: `${need}, and this browser reports ${device.memoryGb} GB (it needs 8 or more). Open this page in a desktop browser on a computer with more memory.` }
  }
  return undefined
}

/** Installs the circuits of a round's parameter set, once per session. */
export async function ensureCircuits(paramSet: number) {
  const blocker = ballotBlocker(paramSet)
  if (blocker) throw new Error(blocker.message)
  const entry = CIRCUITS[paramSet]
  const { registeredPreset, setCircuits } = await loadCrispSdk()
  const active = registeredPreset() ?? loading?.preset
  // Proving against circuits of another preset produces ballots the verifier rejects.
  if (active && active !== entry.preset) {
    throw new Error(`Circuits for ${active} are loaded; reload the page to vote on this poll.`)
  }
  if (registeredPreset() === entry.preset) return
  loading ??= {
    preset: entry.preset,
    done: entry
      .load()
      .then(async ({ loadCircuits }) => setCircuits(await loadCircuits()))
      .catch((error) => {
        loading = undefined
        throw error
      }),
  }
  await loading.done
}

/**
 * Frees the base-proof prover's WASM instance once a secure-8192 ballot is proved. Its memory grows to several GB and WASM memory is
 * never returned, while the Aztec transaction proof that follows needs its own instance; both alive at once is what a browser cannot
 * hold. The next ballot starts a new instance (its SRS is fetched again, from the browser's HTTP cache). insecure-64 keeps its small instance.
 */
export async function releaseBallotProver(paramSet: number) {
  if (presetOf(paramSet) !== 'secure-8192') return
  const { destroyBBApi } = await loadCrispSdk()
  destroyBBApi()
}
