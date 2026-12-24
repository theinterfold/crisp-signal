/**
 * The Content-Security-Policy of a production build. The slot keys of every poll sit in localStorage, readable by any script of the
 * origin, so the policy is what stops one injected or compromised script from sending them anywhere: scripts only from the site (plus
 * WebAssembly compilation, which the provers need), connections only to the hosts the app uses.
 *
 * It is built from the build's own configuration (`vite.config.ts` injects it as a `<meta>` tag, which must come first in the page) because the
 * hosts differ by network and by the optional overrides, so a fixed header would either block a deployment's own node or allow any
 * host. `frame-ancestors` cannot be set from a `<meta>` tag; `vercel.json` sends it as a header, with the other hardening headers.
 */

export type CspHosts = {
  /** The CRISP server (committee key, staging, fee tickets, and on testnet the Ethereum reads). */
  crispServer: string
  /** The Aztec node voters read and send transactions through. */
  aztecNode: string
  /** The Ethereum endpoint when it is not the CRISP server's (mainnet, or a development override). */
  l1Rpc?: string
  /** The IPFS gateway poll details are read from. */
  ipfsGateway: string
  /** The CRISP server and Ethereum endpoint of voter-list polls (testnet only). */
  members?: readonly string[]
}

/** Hosts every build talks to whatever its configuration. */
const FIXED_CONNECT = [
  // bb.js downloads the proving SRS from these (the primary, its fallback, and the earlier name).
  'https://crs.aztec-cdn.foundation',
  'https://crs.aztec-labs.com',
  'https://crs.aztec.network',
  // The ZKPassport SDK: its relay (a WebSocket the phone answers through) and its circuit, version and certificate files.
  'wss://bridge.zkpassport.id',
  'https://*.zkpassport.id',
  // WalletConnect, which only the create page's wallet modal loads.
  'https://*.walletconnect.com',
  'https://*.walletconnect.org',
  'wss://*.walletconnect.com',
  'wss://*.walletconnect.org',
  'https://*.reown.com',
  'https://*.web3modal.org',
]

const origin = (url: string) => new URL(url).origin

function policyOf(connect: readonly string[], extra: readonly string[] = []): string {
  return [
    "default-src 'self'",
    // No inline script and no eval; `wasm-unsafe-eval` only lets WebAssembly compile (bb.js, the Noir and FHE modules).
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self' blob:",
    `connect-src ${[...new Set(connect)].join(' ')}`,
    // React sets style attributes, which need 'unsafe-inline'; styles cannot run script.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.walletconnect.com https://*.walletconnect.org",
    "font-src 'self' data:",
    'frame-src https://verify.walletconnect.com https://verify.walletconnect.org',
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    ...extra,
  ].join('; ')
}

/** The policy of one build, from the hosts it is configured with (injected as a `<meta>` tag, see `vite.config.ts`). */
export function contentSecurityPolicy(hosts: CspHosts): string {
  // `data:` lets bb.js fetch the WebAssembly module it inlines as a data URL; a data URL reaches no host.
  return policyOf(["'self'", 'data:', origin(hosts.crispServer), origin(hosts.aztecNode), ...(hosts.l1Rpc ? [origin(hosts.l1Rpc)] : []), origin(hosts.ipfsGateway), ...(hosts.members ?? []).map(origin), ...FIXED_CONNECT])
}

/**
 * Hosts the static header allows. A `<meta>` policy does not govern a worker's own script (a worker takes the policy of its response),
 * so `vercel.json` sends a policy as a header too, for every page and script, and a header cannot depend on the build: this is a superset
 * of what any default build connects to (the Interfold's own domain for the CRISP servers, dRPC for the Aztec nodes and Ethereum, the
 * public and Alchemy Ethereum endpoints, the Pinata gateway). Both policies apply, so a page is bound by the narrower one. A build whose
 * own hosts are not covered here fails (`uncoveredBy`), so a different node or gateway means editing the header in `vercel.json` too.
 */
export const HEADER_CONNECT_HOSTS = [
  'https://*.theinterfold.com',
  'https://*.drpc.org',
  'https://ethereum-rpc.publicnode.com',
  'https://eth-mainnet.g.alchemy.com',
  'https://gateway.pinata.cloud',
  // A dedicated Pinata gateway (`<name>.mypinata.cloud`), which the production project's VITE_IPFS_GATEWAY names.
  'https://*.mypinata.cloud',
]

/** The full policy `vercel.json` sends as a header: the one above for the broadest hosts, and the directives only a header can carry. */
export const headerPolicy = (): string => policyOf(["'self'", 'data:', ...HEADER_CONNECT_HOSTS, ...FIXED_CONNECT], ["frame-ancestors 'none'"])

const connectSourcesOf = (policy: string): string[] => (policy.split('; ').find((d) => d.startsWith('connect-src '))?.split(' ').slice(1) ?? [])

/**
 * Whether `allowed` (a CSP host source, possibly `scheme://*.host`, possibly with a port) covers `source`. As in CSP, a source without a
 * port means the scheme's default port only, so `https://*.drpc.org` does not cover `https://node.drpc.org:8443`: that needs the port
 * listed (`https://*.drpc.org:8443`, or the exact host and port).
 */
function covers(allowed: string, source: string): boolean {
  if (allowed === source) return true
  const wildcard = /^([a-z]+):\/\/\*\.([^/:]+)(:\d+)?$/.exec(allowed)
  if (!wildcard) return false
  const [, scheme, suffix, port = ''] = wildcard
  const target = /^([a-z]+):\/\/([^/:]+)(:\d+)?$/.exec(source)
  return target !== null && target[1] === scheme && target[2].endsWith(`.${suffix}`) && (target[3] ?? '') === port
}

/** The connection sources of `policy` that the connection sources of `header` do not allow. */
export function uncoveredBy(header: string, policy: string): string[] {
  const allowed = connectSourcesOf(header)
  return connectSourcesOf(policy).filter((source) => !allowed.some((a) => covers(a, source)))
}
