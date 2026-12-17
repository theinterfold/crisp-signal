/** Hosts a build uses unless its environment overrides them. `config.ts` (runtime) and `vite.config.ts` (the build's Content-Security-Policy) read the same ones. */
export const DEFAULT_HOSTS = {
  testnetCrispServer: 'https://private-crisp.theinterfold.com/aztec',
  testnetAztecNode: 'https://aztec-testnet.drpc.org',
  mainnetAztecNode: 'https://aztec-mainnet.drpc.org',
  ipfsGateway: 'https://gateway.pinata.cloud/ipfs/',
} as const
