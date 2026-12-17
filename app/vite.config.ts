// SPDX-License-Identifier: LGPL-3.0-only
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Plugin as EsbuildPlugin } from 'esbuild'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { contentSecurityPolicy, uncoveredBy } from './src/csp'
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
      server.middlewares.use('/api/pin', async (req, res) => {
        try {
          const chunks: Buffer[] = []
          for await (const chunk of req) chunks.push(chunk as Buffer)
          const { POST } = await server.ssrLoadModule('/api/pin.ts')
          if (req.method !== 'POST') {
            res.statusCode = 405
            return res.end()
          }
          const headers = new Headers()
          for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value)
          const response: Response = await POST(
            new Request(`http://${req.headers.host ?? 'localhost'}/api/pin`, { method: 'POST', headers, body: Buffer.concat(chunks) }),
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
      policy = contentSecurityPolicy({ crispServer, aztecNode, l1Rpc: l1Rpc || undefined, ipfsGateway })
      // The header of `vercel.json` also applies and cannot depend on the build: refuse a build whose hosts it would block.
      const vercel = JSON.parse(readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8')) as { headers: { headers: { key: string; value: string }[] }[] }
      const header = vercel.headers.flatMap((h) => h.headers).find((h) => h.key === 'Content-Security-Policy')?.value ?? ''
      const blocked = uncoveredBy(header, policy)
      if (blocked.length > 0) {
        throw new Error(
          `The Content-Security-Policy header of vercel.json does not allow ${blocked.join(', ')}, which this build connects to: add them to HEADER_CONNECT_HOSTS in src/csp.ts and to the header in vercel.json (a test keeps the two equal).`,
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
  plugins: [requireNetworkEnv(), contentSecurityPolicyTag(), react(), nodePolyfills({ include: ['buffer'] }), apiFunctions()],
  server: { port: 5180, headers: isolation },
  preview: { port: 5180, headers: isolation },
})
