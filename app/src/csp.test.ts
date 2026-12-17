import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { contentSecurityPolicy, headerPolicy, uncoveredBy } from './csp'

const hosts = {
  crispServer: 'https://crisp.example.org/aztec',
  aztecNode: 'https://aztec-mainnet.drpc.org',
  l1Rpc: 'https://ethereum-rpc.publicnode.com',
  ipfsGateway: 'https://gateway.pinata.cloud/ipfs/',
}
const directive = (policy: string, name: string) => policy.split('; ').find((d) => d.startsWith(`${name} `))

describe('the Content-Security-Policy of a build', () => {
  const policy = contentSecurityPolicy(hosts)

  it('lets scripts come from the site only, and WebAssembly compile', () => {
    expect(directive(policy, 'script-src')).toBe("script-src 'self' 'wasm-unsafe-eval'")
    expect(directive(policy, 'worker-src')).toBe("worker-src 'self' blob:")
    expect(directive(policy, 'object-src')).toBe("object-src 'none'")
    expect(directive(policy, 'base-uri')).toBe("base-uri 'none'")
  })

  it('connects only to the hosts the build is configured with and the fixed ones, never to any host', () => {
    const connect = directive(policy, 'connect-src')!.split(' ').slice(1)
    for (const host of ['https://crisp.example.org', 'https://aztec-mainnet.drpc.org', 'https://ethereum-rpc.publicnode.com', 'https://gateway.pinata.cloud', 'wss://bridge.zkpassport.id', 'https://crs.aztec-cdn.foundation']) {
      expect(connect).toContain(host)
    }
    expect(connect).toContain('data:')
    expect(connect).not.toContain('https:')
    expect(connect).not.toContain('*')
    // A path in a configured URL is not a source of its own: the origin is.
    expect(connect.filter((source) => /^[a-z]+:\/\/[^/]+\/./.test(source))).toEqual([])
  })

  it('has no Ethereum endpoint of its own when the server reads Ethereum (testnet)', () => {
    const testnet = contentSecurityPolicy({ ...hosts, l1Rpc: undefined })
    expect(directive(testnet, 'connect-src')).not.toContain('publicnode')
  })

  it('follows an overridden node, gateway and server', () => {
    const custom = contentSecurityPolicy({ crispServer: 'https://s.example.net', aztecNode: 'https://node.example.net:8080/', ipfsGateway: 'https://ipfs.example.net/ipfs/' })
    const connect = directive(custom, 'connect-src')!
    expect(connect).toContain('https://node.example.net:8080')
    expect(connect).toContain('https://ipfs.example.net')
    expect(connect).not.toContain('drpc.org')
  })
})

describe('the policy sent as a header (vercel.json)', () => {
  const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as { headers: { headers: { key: string; value: string }[] }[] }
  const header = vercel.headers[0].headers.find((h) => h.key === 'Content-Security-Policy')!.value

  it('is the one csp.ts builds, so workers and pages are held to the same rules, and it forbids framing', () => {
    expect(header).toBe(headerPolicy())
    expect(header).toContain("frame-ancestors 'none'")
    expect(header).toContain("worker-src 'self' blob:")
  })

  it('covers the hosts of a default testnet and mainnet build', () => {
    for (const build of [
      { crispServer: 'https://private-crisp.theinterfold.com/aztec', aztecNode: 'https://aztec-testnet.drpc.org', ipfsGateway: 'https://gateway.pinata.cloud/ipfs/' },
      { crispServer: 'https://crisp.theinterfold.com', aztecNode: 'https://aztec-mainnet.drpc.org', l1Rpc: 'https://ethereum-rpc.publicnode.com', ipfsGateway: 'https://gateway.pinata.cloud/ipfs/' },
      // The `crisp-signal` Vercel project's gateway: a dedicated Pinata one.
      { crispServer: 'https://private-crisp.theinterfold.com/aztec', aztecNode: 'https://aztec-testnet.drpc.org', ipfsGateway: 'https://ivory-dark-lion-433.mypinata.cloud/ipfs/' },
    ]) {
      expect(uncoveredBy(header, contentSecurityPolicy(build))).toEqual([])
    }
  })

  it('names the hosts a build uses that it does not allow, so the build can fail instead of the page', () => {
    const custom = contentSecurityPolicy({ crispServer: 'https://crisp.example.org', aztecNode: 'https://node.example.net:8080', ipfsGateway: 'https://ipfs.example.net/ipfs/' })
    expect(uncoveredBy(header, custom)).toEqual(['https://crisp.example.org', 'https://node.example.net:8080', 'https://ipfs.example.net'])
    // A wildcard needs a label in front of the suffix: the bare domain and look-alike suffixes are not covered.
    expect(uncoveredBy(header, contentSecurityPolicy({ crispServer: 'https://theinterfold.com', aztecNode: 'https://evil-theinterfold.com', ipfsGateway: 'https://gateway.pinata.cloud' }))).toEqual([
      'https://theinterfold.com',
      'https://evil-theinterfold.com',
    ])
  })

  it('accounts for ports: a wildcard covers the default port only, so a configured port must be listed', () => {
    const custom = contentSecurityPolicy({ crispServer: 'https://crisp.theinterfold.com', aztecNode: 'https://node.drpc.org:8443', ipfsGateway: 'https://gateway.pinata.cloud/ipfs/' })
    expect(uncoveredBy(header, custom)).toEqual(['https://node.drpc.org:8443'])
    // Listed with its port, by wildcard or exactly, it is covered; another port or no port still is not.
    const withPort = (extra: string) => header.replace("connect-src 'self'", `connect-src 'self' ${extra}`)
    expect(uncoveredBy(withPort('https://*.drpc.org:8443'), custom)).toEqual([])
    expect(uncoveredBy(withPort('https://node.drpc.org:8443'), custom)).toEqual([])
    expect(uncoveredBy(withPort('https://*.drpc.org:9000'), custom)).toEqual(['https://node.drpc.org:8443'])
    // The other way: a port in the header does not cover the default port.
    const plain = contentSecurityPolicy({ crispServer: 'https://crisp.theinterfold.com', aztecNode: 'https://node.example.net', ipfsGateway: 'https://gateway.pinata.cloud/ipfs/' })
    expect(uncoveredBy(withPort('https://*.example.net:8443'), plain)).toEqual(['https://node.example.net'])
  })
})
