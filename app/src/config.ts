import { getAddress, isAddress, type Address, type Hex } from 'viem'
import { mainnet, sepolia } from 'viem/chains'
import { mainnetEnvError, mainnetEnvProblems, parseNetwork, type NetworkName } from './networkEnv'

/*
 * One build serves one network, chosen by `VITE_NETWORK` (`testnet`, the default, or `mainnet`):
 *   - testnet: Ethereum Sepolia + the Aztec testnet, poll-testnet.theinterfold.com. Mock ZKPassport documents allowed.
 *   - mainnet: Ethereum mainnet + Aztec mainnet, poll.theinterfold.com. Mock documents never: the board refuses them on chain, and
 *     the app does not offer them.
 * Every value that differs between the two lives in the table below; nothing else in the app names a network.
 */

function address(name: string, value: string | undefined): Address {
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env and fill it in.`)
  if (!isAddress(value)) throw new Error(`${name} is not an address: ${value}`)
  return getAddress(value)
}

const trimSlashes = (url: string) => url.replace(/\/+$/, '')

const env = import.meta.env

type NetworkConfig = {
  name: NetworkName
  chain: typeof sepolia | typeof mainnet
  /** Ethereum JSON-RPC for every L1 read. */
  rpcUrl: string
  interfold: Address
  /** `CrispSignalAztec`, the board that lists the polls. */
  board: Address
  /** The CRISP server running in Aztec mode (`PROGRAM_KIND=aztec`): it stages ciphertexts and attests availability. */
  crispServerUrl: string
  /** The Aztec node voters transact through, and the one polls are read from. */
  aztecNodeUrl: string
  /** Aztec-Scan's instance for the network of the node above. Its pages are `/tx-effects/<hash>` and `/contracts/instances/<address>`. */
  aztecExplorerUrl: string
  /**
   * The ZKPassport domain the `CrispAztec` contract was deployed with. ZKPassport shows it to voters and derives identifiers from it,
   * so it is fixed by the deployment, not by the host the app is served from.
   */
  zkPassportDomain: string
  /**
   * The Aztec network ZKPassport proofs are also bound to (`aztec_testnet` or `aztec`). It must match the verifier the deployed
   * `CrispAztec` vendors: one that checks the chain needs it, one from before ZKPassport's chain binding rejects it with
   * "param commitment mismatch" (and the other way round).
   */
  zkPassportAztecNetwork: 'aztec' | 'aztec_testnet' | undefined
  /** The BFV parameter set of the network's ciphernodes (Interfold's `paramSet`). */
  paramSet: number
  /**
   * The crypto configuration Interfold binds to a BFV parameter set AND a committee size (`ActiveCryptoConfig.configIdForRequest`).
   * A request names the one it expects, so a coordinator upgrade cannot switch circuits under it; any other combination reverts with
   * `CryptoConfigChanged`. Keyed `paramSet:committeeSize`, and listing only the combinations this network's Interfold accepts.
   */
  cryptoConfigIds: Readonly<Record<string, Hex>>
  /** The Interfold `CommitteeSize`s the create page offers. */
  committeeSizes: readonly number[]
  /** The token Interfold charges in, when the app pins it (the create page refuses an Interfold that charges in another one). */
  feeToken: Address | undefined
  /** Testnet fee-token faucet; none on mainnet. */
  faucet: Address | undefined
  /** Whether polls may accept ZKPassport mock (test) documents: the create page offers the option, the board must allow it. */
  allowMockDocuments: boolean
  /** The other site, for the link between them. */
  sibling: { label: string; url: string }
}

function testnet(): NetworkConfig {
  return {
    name: 'testnet',
    chain: sepolia,
    rpcUrl: env.VITE_SEPOLIA_RPC_URL || 'https://ethereum-sepolia.publicnode.com',
    // The running Sepolia deployment (`@interfold/contracts` 0.20.0, `@crisp-e3/sdk` 0.29.0).
    interfold: '0x5611c8aa517FE57D05229Ff94eA37E88b1b8FDDB',
    // The Sepolia board; its CrispAztec (CRISP PR #27) verifies proofs bound to the Aztec network.
    board: address('VITE_BOARD_ADDRESS', env.VITE_BOARD_ADDRESS || '0x9a4cFc4df48328c5c7212C88984BD75D8281A869'),
    crispServerUrl: trimSlashes(env.VITE_CRISP_SERVER_URL || 'https://private-crisp.theinterfold.com/aztec'),
    aztecNodeUrl: trimSlashes(env.VITE_AZTEC_NODE_URL || 'https://aztec-testnet.drpc.org'),
    aztecExplorerUrl: trimSlashes(env.VITE_AZTEC_EXPLORER_URL || 'https://testnet.aztecscan.xyz'),
    zkPassportDomain: env.VITE_ZKPASSPORT_DOMAIN || 'poll.theinterfold.com',
    zkPassportAztecNetwork: env.VITE_ZKPASSPORT_AZTEC_NETWORK || 'aztec_testnet',
    // Sepolia's ciphernodes run the insecure 64-degree set (id 4); it proves in seconds in a browser.
    paramSet: 4,
    cryptoConfigIds: {
      // insecure-64
      '4:0': '0xd76c4f521394e6cbe1df28036cc5dd5590c6630a403525b5c2b052f9b91507f4',
      '4:1': '0x893989231b402942b005fecdbf9eae21b227d861085433293d0873547ea2816a',
      '4:2': '0x7fa922a08c5501592d02394205bb600219da3e168e0432f076465569116ccfe3',
      // secure-8192
      '3:0': '0x0acc89be9b1f39b0c1ee06493af3bad6f5685bf60e0f1cec7a733e95caaab87a',
      '3:1': '0xebe75e3c1ada2079e5a06e5853d710b67ac296959c6b67f7d82b44312574dd0b',
      '3:2': '0x41d2f2a41bfb17dfb292332d8283b3a9238f9fa8fdc4eecf87de4d777f95c891',
    },
    committeeSizes: [0, 1],
    feeToken: undefined,
    faucet: '0x1B4340A65BB669267BF5DE37385B139987C3F09c',
    allowMockDocuments: true,
    sibling: { label: 'Go to production', url: 'https://poll.theinterfold.com' },
  }
}

function mainnetConfig(): NetworkConfig {
  const problems = mainnetEnvProblems(env)
  if (problems.length > 0) throw mainnetEnvError(problems)
  return {
    name: 'mainnet',
    chain: mainnet,
    rpcUrl: env.VITE_MAINNET_RPC_URL || 'https://ethereum-rpc.publicnode.com',
    // The mainnet Interfold (owned by the DAO's timelock proxy).
    interfold: '0x28cF63B459e6218C69EA97ea7D90541cf648c715',
    board: address('VITE_MAINNET_BOARD_ADDRESS', env.VITE_MAINNET_BOARD_ADDRESS),
    crispServerUrl: trimSlashes(env.VITE_MAINNET_CRISP_SERVER_URL),
    // Aztec mainnet ("Alpha", 6.0.0): L1 chain 1, rollup version 2070860440.
    aztecNodeUrl: trimSlashes(env.VITE_MAINNET_AZTEC_NODE_URL || 'https://aztec-mainnet.drpc.org'),
    aztecExplorerUrl: trimSlashes(env.VITE_MAINNET_AZTEC_EXPLORER_URL || 'https://aztecscan.xyz'),
    zkPassportDomain: env.VITE_MAINNET_ZKPASSPORT_DOMAIN,
    zkPassportAztecNetwork: 'aztec',
    // Production ciphernodes run secure-8192 (id 3). The mainnet Interfold accepts a request of it for the small committee (19 nodes)
    // only: the id below is what its `request` expects (read from its `CryptoConfigChanged` revert), and the other sizes revert with
    // `CommitteeSizeTooSmall` / `CommitteeSizeNotConfigured`.
    paramSet: 3,
    cryptoConfigIds: { '3:2': '0x41d2f2a41bfb17dfb292332d8283b3a9238f9fa8fdc4eecf87de4d777f95c891' },
    committeeSizes: [2],
    // USDS.
    feeToken: '0xdC035D45d973E3EC169d2276DDab16f1e407384F',
    faucet: undefined,
    allowMockDocuments: false,
    sibling: { label: 'Try the testnet', url: 'https://poll-testnet.theinterfold.com' },
  }
}

const NETWORK_NAME = parseNetwork(env.VITE_NETWORK)
export const NETWORK: NetworkConfig = NETWORK_NAME === 'mainnet' ? mainnetConfig() : testnet()

export const IS_MAINNET = NETWORK.name === 'mainnet'
export const CHAIN = NETWORK.chain
export const RPC_URL = NETWORK.rpcUrl
export const CRISP_SERVER_URL = NETWORK.crispServerUrl
export const AZTEC_NODE_URL = NETWORK.aztecNodeUrl
export const AZTEC_EXPLORER_URL = NETWORK.aztecExplorerUrl
export const ZKPASSPORT_DOMAIN = NETWORK.zkPassportDomain
export const ZKPASSPORT_AZTEC_NETWORK = NETWORK.zkPassportAztecNetwork
export const BOARD_ADDRESS = NETWORK.board
export const INTERFOLD_ADDRESS = NETWORK.interfold
export const FAUCET_ADDRESS = NETWORK.faucet
export const FEE_TOKEN = NETWORK.feeToken
export const PARAM_SET = NETWORK.paramSet
export const COMMITTEE_SIZES = NETWORK.committeeSizes
export const ALLOW_MOCK_DOCUMENTS = NETWORK.allowMockDocuments
export const SIBLING_SITE = NETWORK.sibling

/** IPFS reads go through this gateway (the same on both networks: polls' metadata is pinned the same way). */
export const IPFS_GATEWAY: string = (env.VITE_IPFS_GATEWAY || 'https://gateway.pinata.cloud/ipfs/').replace(/\/?$/, '/')
export const WALLETCONNECT_PROJECT_ID: string | undefined = env.VITE_WALLETCONNECT_PROJECT_ID || undefined

/** The config id a request of this parameter set and committee size must expect; throws for a combination Interfold has no id for. */
export function cryptoConfigId(paramSet: number, committeeSize: number): Hex {
  const id = NETWORK.cryptoConfigIds[`${paramSet}:${committeeSize}`]
  if (!id) throw new Error(`Interfold has no crypto configuration for parameter set ${paramSet} with committee size ${committeeSize}.`)
  return id
}
/** CRISP ignores it on-chain; the server and runner read their own configuration. */
export const COMPUTE_PROVIDER_PARAMS = '{"name":"OpenVM","parallel":false,"batch_size":4}'
