/** Hosts a build uses unless its environment overrides them. `config.ts` (runtime) and `vite.config.ts` (the build's Content-Security-Policy) read the same ones. */
export const DEFAULT_HOSTS = {
  testnetCrispServer: 'https://private-crisp.theinterfold.com/aztec',
  testnetAztecNode: 'https://aztec-testnet.drpc.org',
  mainnetAztecNode: 'https://aztec-mainnet.drpc.org',
  // Voter-list polls (testnet pilot) run on the L1 `CRISPProgram`, served by the same host outside Aztec mode. That server's Ethereum
  // endpoint answers only for its own contracts, which the pilot's board is not, so they are read through a public one.
  membersCrispServer: 'https://private-crisp.theinterfold.com',
  membersRpc: 'https://sepolia.drpc.org',
  ipfsGateway: 'https://gateway.pinata.cloud/ipfs/',
} as const
