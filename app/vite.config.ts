// SPDX-License-Identifier: LGPL-3.0-only
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Plugin as EsbuildPlugin } from 'esbuild'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { MAX_LIST_BYTES } from './src/lib/voterList'
import { contentSecurityPolicy, uncoveredBy } from './src/csp'
import { curationProblems } from './src/curation'
import { DEFAULT_HOSTS } from './src/networkDefaults'
import { mainnetEnvError, mainnetEnvProblems, parseNetwork, testnetEnvProblems } from './src/networkEnv'

// bb.js proves with SharedArrayBuffer, which browsers only expose to cross-origin isolated pages.
// Production hosting must send the same two headers.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

/**
 * The PXE's SQLite store starts its worker from `new URL('./worker.js', import.meta.url)`. Pre-bundling moves that code away from
 * the worker file, so under `vite dev` point the URL at the file in place, which Vite then serves and bundles as a worker.
 * (`vite build` resolves the original URL itself.)
 */
function sqliteWorkerUrl(): EsbuildPlugin {
  return {
    name: 'sqlite-worker-url',
    setup(build) {
      build.onLoad({ filter: /@aztec-labs\/kv-store\/dest\/sqlite-opfs\/store\.js$/ }, async ({ path }) => {
        const source = await readFile(path, 'utf8')
        const worker = path.replace(/store\.js$/, 'worker.js')
        return { contents: source.replace("new URL('./worker.js', import.meta.url)", `new URL('/@fs${worker}', import.meta.url)`), loader: 'js' }
      })
    },
  }
}

/**
 * Runs `api/pin.ts` under `vite dev`, as Vercel runs it in production, with server-only variables
 * (PINATA_JWT) read from .env without the VITE_ prefix, so they stay out of the bundle.
 */
function apiFunctions(): Plugin {
  return {
    name: 'crisp-signal-api',
    configureServer(server) {
      const env = loadEnv(server.config.mode, server.config.root, '')
      process.env.PINATA_JWT ??= env.PINATA_JWT
      if (env.VITE_NETWORK) process.env.VITE_NETWORK ??= env.VITE_NETWORK
      server.middlewares.use('/api/pin', async (req, res) => {
        try {
          const chunks: Buffer[] = []
          let size = 0
          for await (const chunk of req) {
            size += (chunk as Buffer).length
            // The function applies its own, tighter limits.
            if (size > MAX_LIST_BYTES) {
              res.statusCode = 413
              res.setHeader('Content-Type', 'application/json')
              return res.end(JSON.stringify({ error: 'The document is too large.' }))
            }
            chunks.push(chunk as Buffer)
          }
          const { POST } = await server.ssrLoadModule('/api/pin.ts')
          if (req.method !== 'POST') {
            res.statusCode = 405
            return res.end()
          }
          const headers = new Headers()
          for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value)
          const response: Response = await POST(
            new Request(`http://${req.headers.host ?? 'localhost'}/api/pin${(req.url ?? '').replace(/^\//, '')}`, { method: 'POST', headers, body: Buffer.concat(chunks) }),
          )
          res.statusCode = response.status
          res.setHeader('Content-Type', response.headers.get('Content-Type') ?? 'application/json')
          res.end(await response.text())
        } catch (error) {
          res.statusCode = 500
          res.end(JSON.stringify({ error: String(error) }))
        }
      })
    },
  }
}

/**
 * A mainnet build (`VITE_NETWORK=mainnet`) needs values of a deployment that may not exist yet (the board, the CRISP server, the
 * CrispFpc, the ZKPassport domain): fail the build, naming each one, rather than ship an app that throws when it opens.
 */
function requireNetworkEnv(): Plugin {
  return {
    name: 'crisp-signal-network-env',
    config(_, { mode }) {
      const env = loadEnv(mode, process.cwd(), 'VITE_')
      const curation = curationProblems(env)
      if (curation.length > 0) throw new Error(['The poll curation is malformed:', ...curation.map((p) => `  - ${p}`)].join('\n'))
      if (parseNetwork(env.VITE_NETWORK) !== 'mainnet') {
        const testnetProblems = testnetEnvProblems(env)
        if (testnetProblems.length > 0) throw new Error(['The testnet build has a malformed variable:', ...testnetProblems.map((p) => `  - ${p}`)].join('\n'))
        return
      }
      const problems = mainnetEnvProblems(env)
      if (problems.length > 0) throw mainnetEnvError(problems)
    },
  }
}

/**
 * The SQLite OPFS VFS starts `new Worker(new URL('sqlite3-opfs-async-proxy.js', import.meta.url))` from a name held in a variable, so the
 * bundler never sees the file and does not emit it; the browser then asks `/assets/sqlite3-opfs-async-proxy.js` and, with the SPA
 * rewrite, gets the HTML page back ("OPFS ... async proxy" errors in the console). Ship the file next to the chunks that ask for it.
 */
function sqliteOpfsProxy(): Plugin {
  return {
    name: 'crisp-signal-sqlite-opfs-proxy',
    apply: 'build',
    async generateBundle() {
      const file = path.join(process.cwd(), 'node_modules/@aztec-labs/sqlite3mc-wasm/vendor/jswasm/sqlite3-opfs-async-proxy.js')
      this.emitFile({ type: 'asset', fileName: 'assets/sqlite3-opfs-async-proxy.js', source: await readFile(file) })
    },
  }
}

/** What a testnet build with the pilots' polls connects to besides. */
const pilotHosts = (env: Record<string, string>) => [
  ...(env.VITE_MEMBERS_BOARD_ADDRESS ? [env.VITE_MEMBERS_CRISP_SERVER_URL || DEFAULT_HOSTS.membersCrispServer, DEFAULT_HOSTS.pilotRpc] : []),
  ...(env.VITE_GATES_BOARD_ADDRESS ? [env.VITE_GATES_CRISP_SERVER_URL || DEFAULT_HOSTS.gatesCrispServer, DEFAULT_HOSTS.pilotRpc] : []),
]

/**
 * Puts the build's Content-Security-Policy (`src/csp.ts`) first in the page. It uses the hosts the build is configured with, the same
 * defaults and overrides `config.ts` reads. Not applied under `vite dev` or `vite preview`, whose hot reload and source maps need eval.
 */
function contentSecurityPolicyTag(): Plugin {
  let policy = ''
  return {
    name: 'crisp-signal-csp',
    apply: 'build',
    // Resolved before the bundle is made, so a build the header of `vercel.json` would block fails at once, not after minutes.
    configResolved(config) {
      const env = loadEnv(config.mode, process.cwd(), 'VITE_')
      const mainnet = parseNetwork(env.VITE_NETWORK) === 'mainnet'
      const crispServer = mainnet ? env.VITE_MAINNET_CRISP_SERVER_URL : env.VITE_CRISP_SERVER_URL || DEFAULT_HOSTS.testnetCrispServer
      const aztecNode = mainnet ? env.VITE_MAINNET_AZTEC_NODE_URL || DEFAULT_HOSTS.mainnetAztecNode : env.VITE_AZTEC_NODE_URL || DEFAULT_HOSTS.testnetAztecNode
      const l1Rpc = mainnet ? env.VITE_MAINNET_L1_RPC_URL : env.VITE_L1_RPC_URL
      const ipfsGateway = env.VITE_IPFS_GATEWAY || DEFAULT_HOSTS.ipfsGateway
      policy = contentSecurityPolicy({ crispServer, aztecNode, l1Rpc: l1Rpc || undefined, ipfsGateway, pilots: mainnet ? undefined : pilotHosts(env) })
      // The header of `vercel.json` also applies and cannot depend on the build: refuse a build whose hosts it would block.
      const vercel = JSON.parse(readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8')) as { headers: { headers: { key: string; value: string }[] }[] }
      const header = vercel.headers.flatMap((h) => h.headers).find((h) => h.key === 'Content-Security-Policy')?.value ?? ''
      const blocked = uncoveredBy(header, policy)
      if (blocked.length > 0) {
        throw new Error(
          `The Content-Security-Policy header of vercel.json does not allow ${blocked.join(', ')}, which this build connects to: add them to HEADER_CONNECT_HOSTS in src/csp.ts and to the header in vercel.json (a test keeps the two equal; a host with a non-default port must be listed with its port).`,
        )
      }
    },
    transformIndexHtml: {
      order: 'pre',
      handler: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: policy }, injectTo: 'head-prepend' }],
    },
  }
}

export default defineConfig({
  define: { global: 'globalThis' },
  optimizeDeps: {
    esbuildOptions: { target: 'esnext', plugins: [sqliteWorkerUrl()] },
    include: ['@crisp-e3/sdk > poseidon-lite'],
    // Pre-bundling breaks the worker URLs these packages resolve relative to themselves.
    exclude: [
      '@noir-lang/noirc_abi',
      '@noir-lang/acvm_js',
      '@noir-lang/noir_js',
      '@aztec-foundation/bb.js',
      '@aztec-foundation/noir-acvm_js',
      '@aztec-foundation/noir-noirc_abi',
      '@aztec/bb.js',
      '@crisp-e3/sdk',
      '@crisp-e3/sdk/insecure-64',
      '@crisp-e3/sdk/secure-8192',
    ],
  },
  worker: { format: 'es' },
  // esnext keeps top-level await native; the SDK's wasm loaders rely on it.
  build: { target: 'esnext' },
  plugins: [requireNetworkEnv(), contentSecurityPolicyTag(), sqliteOpfsProxy(), react(), nodePolyfills({ include: ['buffer'] }), apiFunctions()],
  server: { port: 5180, headers: isolation },
  preview: { port: 5180, headers: isolation },
})
