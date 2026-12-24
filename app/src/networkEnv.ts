import { isAddress } from 'viem'

/**
 * Which network a build targets and what a mainnet build needs from its environment. `vite.config.ts` runs the same check, so a mainnet
 * build with a value missing fails at build time instead of shipping an app that cannot work.
 */

export type NetworkName = 'testnet' | 'mainnet'

/** `VITE_NETWORK`: unset means testnet (what the site served before the split); anything else but the two names is an error. */
export function parseNetwork(value: string | undefined): NetworkName {
  if (value === undefined || value === '' || value === 'testnet') return 'testnet'
  if (value === 'mainnet') return 'mainnet'
  throw new Error(`VITE_NETWORK must be "testnet" or "mainnet", not "${value}".`)
}

type Kind = 'address' | 'aztec address' | 'url' | 'domain'

/**
 * What a mainnet build cannot invent: deployments that are not ours to make and values only their deployer knows. Everything else
 * (Interfold, Aztec node, ZKPassport network, parameter set, crypto config id, fee token) is fixed in `config.ts`.
 * They carry their own `VITE_MAINNET_` names so a testnet `.env` (VITE_BOARD_ADDRESS and the like) can never leak into a mainnet build.
 */
export const MAINNET_REQUIRED_ENV: readonly { name: string; kind: Kind; what: string }[] = [
  { name: 'VITE_MAINNET_BOARD_ADDRESS', kind: 'address', what: 'the CrispSignalAztec board deployed on Ethereum mainnet (its mock-documents flag must be false)' },
  { name: 'VITE_MAINNET_CRISP_SERVER_URL', kind: 'url', what: 'the CRISP server in Aztec mode that serves mainnet rounds' },
  { name: 'VITE_MAINNET_FEE_FPC_ADDRESS', kind: 'aztec address', what: 'the CrispFpc deployed on Aztec mainnet, which pays voters\' fees (mainnet has no SponsoredFPC, and the build never falls back to one)' },
  { name: 'VITE_MAINNET_ZKPASSPORT_DOMAIN', kind: 'domain', what: 'the domain the mainnet CrispAztec contract on Aztec was deployed with (ZKPassport proofs are bound to it)' },
  { name: 'VITE_MAINNET_CRISP_PROGRAM_ADDRESS', kind: 'address', what: 'the CRISPAztecProgram on Ethereum mainnet the board requests rounds from: the app refuses a board or an Interfold round that names another' },
  { name: 'VITE_MAINNET_CRISP_AZTEC_ADDRESS', kind: 'aztec address', what: 'the CrispAztec instance on Aztec mainnet that program is wired to (its address commits to its constructor arguments): the app refuses any other' },
  { name: 'VITE_MAINNET_L1_RPC_URL', kind: 'url', what: 'an Ethereum mainnet JSON-RPC endpoint (https) that the CRISP server operator does not run: every L1 read, the committee key commitment and the tally included, goes through it' },
]

/**
 * Optional on mainnet, but a value that is set must be an https URL: a typo (a missing scheme, `http:`) would otherwise reach the page as
 * a mixed-content or unreachable node, gateway or explorer.
 */
export const MAINNET_OPTIONAL_URLS: readonly { name: string; what: string }[] = [
  { name: 'VITE_MAINNET_AZTEC_NODE_URL', what: 'the Aztec mainnet node (default https://aztec-mainnet.drpc.org)' },
  { name: 'VITE_MAINNET_AZTEC_EXPLORER_URL', what: 'the Aztec block explorer (default https://aztecscan.xyz)' },
  { name: 'VITE_IPFS_GATEWAY', what: 'the IPFS gateway poll metadata is read from' },
]

/** A 32-byte Aztec address (`0x` + 64 hex digits), not zero. */
export const isAztecAddress = (value: string): boolean => /^0x[0-9a-fA-F]{64}$/.test(value) && !/^0x0{64}$/.test(value)

function valid(kind: Kind, value: string): boolean {
  // The check `config.ts` makes at runtime (mixed-case values must carry a valid checksum), so a value that passes here loads there.
  if (kind === 'address') return isAddress(value) && !/^0x0{40}$/.test(value)
  if (kind === 'aztec address') return isAztecAddress(value)
  if (kind === 'url') return /^https:\/\/[^\s/]+(\/\S*)?$/.test(value)
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(value)
}

/** What is missing or malformed for a mainnet build, one sentence each; empty when the build can go ahead. */
export function mainnetEnvProblems(env: Record<string, string | undefined>): string[] {
  const problems: string[] = []
  for (const { name, kind, what } of MAINNET_REQUIRED_ENV) {
    const value = env[name]
    if (!value) problems.push(`${name} is not set: it is ${what}.`)
    else if (!valid(kind, value)) problems.push(`${name} is not a valid ${kind}: "${value}" (${what}).`)
  }
  for (const { name, what } of MAINNET_OPTIONAL_URLS) {
    const value = env[name]
    if (value && !valid('url', value)) problems.push(`${name} is not a valid https URL: "${value}" (${what}).`)
  }
  // The point of the L1 endpoint is that the server cannot answer for it.
  const [rpc, server] = [env.VITE_MAINNET_L1_RPC_URL, env.VITE_MAINNET_CRISP_SERVER_URL]
  if (rpc && server && valid('url', rpc) && valid('url', server) && new URL(rpc).hostname === new URL(server).hostname) {
    problems.push('VITE_MAINNET_L1_RPC_URL is on the CRISP server\'s host (whatever the port): the Ethereum endpoint must not be one the server operator controls.')
  }
  return problems
}

/** What is malformed in the optional testnet variables (a typo must fail the build, not the page). */
export function testnetEnvProblems(env: Record<string, string | undefined>): string[] {
  const { VITE_FEE_FPC_ADDRESS: fpc, VITE_MEMBERS_BOARD_ADDRESS: members, VITE_GATES_BOARD_ADDRESS: gates } = env
  return [
    ...(fpc && !isAztecAddress(fpc) ? [`VITE_FEE_FPC_ADDRESS is not a 32-byte Aztec address (0x and 64 hex digits, not zero): "${fpc}".`] : []),
    ...(members && !valid('address', members) ? [`VITE_MEMBERS_BOARD_ADDRESS is not a valid address: "${members}".`] : []),
    ...(gates && !valid('address', gates) ? [`VITE_GATES_BOARD_ADDRESS is not a valid address: "${gates}".`] : []),
    ...(gates
      ? (['VITE_ID_GATE_ADDRESS', 'VITE_LIST_GATE_ADDRESS'] as const)
          .filter((name) => !isAztecAddress(env[name] ?? ''))
          .map((name) => `${name} is not a 32-byte Aztec address, which polls with gates (VITE_GATES_BOARD_ADDRESS) need: "${env[name] ?? ''}".`)
      : []),
  ]
}

/** The error a mainnet build with problems fails with. */
export function mainnetEnvError(problems: string[]): Error {
  return new Error(
    ['VITE_NETWORK=mainnet cannot be built yet, the mainnet deployment is incomplete:', ...problems.map((p) => `  - ${p}`)].join('\n'),
  )
}
