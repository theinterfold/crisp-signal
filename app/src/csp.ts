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

export function contentSecurityPolicy(hosts: CspHosts): string {
  // `data:` lets bb.js fetch the WebAssembly module it inlines as a data URL; a data URL reaches no host.
  const connect = [...new Set(["'self'", 'data:', origin(hosts.crispServer), origin(hosts.aztecNode), ...(hosts.l1Rpc ? [origin(hosts.l1Rpc)] : []), origin(hosts.ipfsGateway), ...FIXED_CONNECT])]
  return [
    "default-src 'self'",
    // No inline script and no eval; `wasm-unsafe-eval` only lets WebAssembly compile (bb.js, the Noir and FHE modules).
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self' blob:",
    `connect-src ${connect.join(' ')}`,
    // React sets style attributes, which need 'unsafe-inline'; styles cannot run script.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.walletconnect.com https://*.walletconnect.org",
    "font-src 'self' data:",
    "frame-src https://verify.walletconnect.com https://verify.walletconnect.org",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ')
}
