import { describe, expect, it } from 'vitest'
import { contentSecurityPolicy } from './csp'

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
