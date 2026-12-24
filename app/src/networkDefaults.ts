/** Hosts a build uses unless its environment overrides them. `config.ts` (runtime) and `vite.config.ts` (the build's Content-Security-Policy) read the same ones. */
export const DEFAULT_HOSTS = {
  testnetCrispServer: 'https://private-crisp.theinterfold.com/aztec',
  testnetAztecNode: 'https://aztec-testnet.drpc.org',
  mainnetAztecNode: 'https://aztec-mainnet.drpc.org',
  // Voter-list polls and polls with gates (testnet pilots) have a program, and so a CRISP server, of their own. Their Ethereum reads go
  // through a public endpoint: a CRISP server's answers only for its own contracts.
  membersCrispServer: 'https://private-crisp.theinterfold.com/aztec-lists',
  gatesCrispServer: 'https://private-crisp.theinterfold.com/aztec-gates',
  pilotRpc: 'https://sepolia.drpc.org',
  ipfsGateway: 'https://gateway.pinata.cloud/ipfs/',
} as const
