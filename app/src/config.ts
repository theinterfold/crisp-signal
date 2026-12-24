import { getAddress, isAddress, type Address, type Hex } from 'viem'
import { mainnet, sepolia } from 'viem/chains'
import { DEFAULT_HOSTS } from './networkDefaults'
import { isAztecAddress, mainnetEnvError, mainnetEnvProblems, parseNetwork, type NetworkName } from './networkEnv'
import { parsePollIds, parsePollRefs, type PollRef } from './curation'

/*
 * One build serves one network, chosen by `VITE_NETWORK` (`testnet`, the default, or `mainnet`):
 *   - testnet: Ethereum Sepolia + the Aztec testnet, poll-testnet.theinterfold.com. Mock ZKPassport documents allowed.
 *   - mainnet: Ethereum mainnet + Aztec mainnet, poll.theinterfold.com. Mock documents never: the board refuses them on chain (and
 *     the app offers them only where the board says it allows them, `ALLOW_MOCK_DOCUMENTS()`).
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
  /**
   * Ethereum JSON-RPC for every L1 read. Testnet: the CRISP server's read-only, allowlisted endpoint (`<crispServerUrl>/chain/rpc`), so the
   * bundle carries no provider key; the server answers only for the contracts it is configured with (`INDEX_CONTRACTS`). Mainnet: the
   * required `VITE_MAINNET_L1_RPC_URL`, an endpoint the server operator does not run, because the server must not be the app's only view
   * of Ethereum (it would name the Aztec contract, the committee key and the tally). Wallet writes go through the user's wallet.
   */
  rpcUrl: string
  interfold: Address
  /** `CrispSignalAztec`, the board that lists the polls. */
  board: Address
  /**
   * Mainnet only: the `CRISPAztecProgram` and the `CrispAztec` instance the build was made for. What the board and the program say on L1
   * must equal them (`lib/deployment.ts`), so no RPC answer can point voters at another contract. Undefined on testnet.
   */
  pinned: { program: Address; aztecContract: Hex } | undefined
  /** The CRISP server running in Aztec mode (`PROGRAM_KIND=aztec`): it stages ciphertexts and attests availability. */
  crispServerUrl: string
  /**
   * The `CrispFpc` that pays voters' fees (32-byte Aztec address). Mainnet has no SponsoredFPC, so it is required there; the testnet
   * uses one only when `VITE_FEE_FPC_ADDRESS` is set, else Aztec's SponsoredFPC pays. Its tickets come from `crispServerUrl` (`/voting/remote-input/fee-ticket`).
   */
  feeFpc: Hex | undefined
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
  /** The other site, for the link between them. */
  sibling: { label: string; url: string }
  /** Voter-list polls (`CrispSignalMembers`): a testnet pilot, on when the build names its board. Undefined on mainnet, where no page of it exists. */
  members: PilotConfig | undefined
  /** Polls with gates (`CrispSignalGated`): a testnet pilot in the same way. */
  gates: GatesConfig | undefined
}

/** The board of a testnet pilot, whose polls run on a program of their own. */
export type PilotConfig = {
  /** Names its CRISP program, which names its Aztec contract. */
  board: Address
  /** The CRISP server that serves that program (`PROGRAM_KIND=aztec-list` or `aztec-gated`): one server serves one program. */
  crispServerUrl: string
  rpcUrl: string
}

/** The gates this site can explain to voters and pass, by their Aztec addresses (`lib/gates.ts`). */
export type GatesConfig = PilotConfig & { idGate: Hex; listGate: Hex }

function aztecAddress(name: string, value: string | undefined): Hex {
  if (!value || !isAztecAddress(value)) throw new Error(`${name} is not a 32-byte Aztec address: ${value}`)
  return value.toLowerCase() as Hex
}

function testnet(): Omit<NetworkConfig, 'rpcUrl'> & { rpcOverride: string | undefined } {
  return {
    name: 'testnet',
    chain: sepolia,
    // Local development only: read through another endpoint.
    rpcOverride: env.VITE_L1_RPC_URL,
    // The running Sepolia deployment (`@interfold/contracts` 0.20.0, `@crisp-e3/sdk` 0.29.0).
    interfold: '0x5611c8aa517FE57D05229Ff94eA37E88b1b8FDDB',
    // The Sepolia board; its CrispAztec (CRISP PR #27) verifies proofs bound to the Aztec network.
    board: address('VITE_BOARD_ADDRESS', env.VITE_BOARD_ADDRESS || '0x1564dA6aF49A18F0a8E394150d3f4f370F82b084'),
    pinned: undefined,
    crispServerUrl: trimSlashes(env.VITE_CRISP_SERVER_URL || DEFAULT_HOSTS.testnetCrispServer),
    // Optional: a CrispFpc on the Aztec testnet turns on the server's fee tickets (as on mainnet); unset, Aztec's SponsoredFPC pays.
    feeFpc: env.VITE_FEE_FPC_ADDRESS ? aztecAddress('VITE_FEE_FPC_ADDRESS', env.VITE_FEE_FPC_ADDRESS) : undefined,
    aztecNodeUrl: trimSlashes(env.VITE_AZTEC_NODE_URL || DEFAULT_HOSTS.testnetAztecNode),
    aztecExplorerUrl: trimSlashes(env.VITE_AZTEC_EXPLORER_URL || 'https://testnet.aztecscan.xyz'),
    zkPassportDomain: env.VITE_ZKPASSPORT_DOMAIN || 'poll-testnet.theinterfold.com',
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
    sibling: { label: 'Go to production', url: 'https://poll.theinterfold.com' },
    members: env.VITE_MEMBERS_BOARD_ADDRESS
      ? {
          board: address('VITE_MEMBERS_BOARD_ADDRESS', env.VITE_MEMBERS_BOARD_ADDRESS),
          crispServerUrl: trimSlashes(env.VITE_MEMBERS_CRISP_SERVER_URL || DEFAULT_HOSTS.membersCrispServer),
          rpcUrl: env.VITE_L1_RPC_URL || DEFAULT_HOSTS.pilotRpc,
        }
      : undefined,
    gates: env.VITE_GATES_BOARD_ADDRESS
      ? {
          board: address('VITE_GATES_BOARD_ADDRESS', env.VITE_GATES_BOARD_ADDRESS),
          crispServerUrl: trimSlashes(env.VITE_GATES_CRISP_SERVER_URL || DEFAULT_HOSTS.gatesCrispServer),
          rpcUrl: env.VITE_L1_RPC_URL || DEFAULT_HOSTS.pilotRpc,
          idGate: aztecAddress('VITE_ID_GATE_ADDRESS', env.VITE_ID_GATE_ADDRESS),
          listGate: aztecAddress('VITE_LIST_GATE_ADDRESS', env.VITE_LIST_GATE_ADDRESS),
        }
      : undefined,
  }
}

function mainnetConfig(): Omit<NetworkConfig, 'rpcUrl'> & { rpcOverride: string | undefined } {
  // Named one by one: handing over all of `import.meta.env` would put every VITE_ variable of the environment into the bundle.
  const problems = mainnetEnvProblems({
    VITE_MAINNET_BOARD_ADDRESS: env.VITE_MAINNET_BOARD_ADDRESS,
    VITE_MAINNET_CRISP_SERVER_URL: env.VITE_MAINNET_CRISP_SERVER_URL,
    VITE_MAINNET_FEE_FPC_ADDRESS: env.VITE_MAINNET_FEE_FPC_ADDRESS,
    VITE_MAINNET_ZKPASSPORT_DOMAIN: env.VITE_MAINNET_ZKPASSPORT_DOMAIN,
    VITE_MAINNET_CRISP_PROGRAM_ADDRESS: env.VITE_MAINNET_CRISP_PROGRAM_ADDRESS,
    VITE_MAINNET_CRISP_AZTEC_ADDRESS: env.VITE_MAINNET_CRISP_AZTEC_ADDRESS,
    VITE_MAINNET_AZTEC_NODE_URL: env.VITE_MAINNET_AZTEC_NODE_URL,
    VITE_MAINNET_AZTEC_EXPLORER_URL: env.VITE_MAINNET_AZTEC_EXPLORER_URL,
    VITE_IPFS_GATEWAY: env.VITE_IPFS_GATEWAY,
    VITE_MAINNET_L1_RPC_URL: env.VITE_MAINNET_L1_RPC_URL,
  })
  if (problems.length > 0) throw mainnetEnvError(problems)
  return {
    name: 'mainnet',
    chain: mainnet,
    rpcOverride: env.VITE_MAINNET_L1_RPC_URL,
    // The mainnet Interfold (owned by the DAO's timelock proxy).
    interfold: '0x28cF63B459e6218C69EA97ea7D90541cf648c715',
    board: address('VITE_MAINNET_BOARD_ADDRESS', env.VITE_MAINNET_BOARD_ADDRESS),
    pinned: {
      program: address('VITE_MAINNET_CRISP_PROGRAM_ADDRESS', env.VITE_MAINNET_CRISP_PROGRAM_ADDRESS),
      aztecContract: env.VITE_MAINNET_CRISP_AZTEC_ADDRESS.toLowerCase() as Hex,
    },
    crispServerUrl: trimSlashes(env.VITE_MAINNET_CRISP_SERVER_URL),
    feeFpc: env.VITE_MAINNET_FEE_FPC_ADDRESS.toLowerCase() as Hex,
    // Aztec mainnet ("Alpha", 6.0.0): L1 chain 1, rollup version 2070860440.
    aztecNodeUrl: trimSlashes(env.VITE_MAINNET_AZTEC_NODE_URL || DEFAULT_HOSTS.mainnetAztecNode),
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
    sibling: { label: 'Try the testnet', url: 'https://poll-testnet.theinterfold.com' },
    members: undefined,
    gates: undefined,
  }
}

const NETWORK_NAME = parseNetwork(env.VITE_NETWORK)
const selected = NETWORK_NAME === 'mainnet' ? mainnetConfig() : testnet()
const { rpcOverride, ...rest } = selected
export const NETWORK: NetworkConfig = { ...rest, rpcUrl: trimSlashes(rpcOverride || `${selected.crispServerUrl}/chain/rpc`) }

export const IS_MAINNET = NETWORK.name === 'mainnet'
export const CHAIN = NETWORK.chain
export const RPC_URL = NETWORK.rpcUrl
export const CRISP_SERVER_URL = NETWORK.crispServerUrl
export const FEE_FPC_ADDRESS = NETWORK.feeFpc
/** Where the CRISP server issues fee tickets (`CrispFpc` vouchers). */
export const FEE_TICKET_URL = `${NETWORK.crispServerUrl}/voting/remote-input/fee-ticket`
export const AZTEC_NODE_URL = NETWORK.aztecNodeUrl
export const AZTEC_EXPLORER_URL = NETWORK.aztecExplorerUrl
export const ZKPASSPORT_DOMAIN = NETWORK.zkPassportDomain
export const ZKPASSPORT_AZTEC_NETWORK = NETWORK.zkPassportAztecNetwork
export const BOARD_ADDRESS = NETWORK.board
/** Mainnet: the program and Aztec contract this build is made for (undefined on testnet); see `NetworkConfig.pinned`. */
export const PINNED_DEPLOYMENT = NETWORK.pinned
export const INTERFOLD_ADDRESS = NETWORK.interfold
export const FAUCET_ADDRESS = NETWORK.faucet
export const FEE_TOKEN = NETWORK.feeToken
export const PARAM_SET = NETWORK.paramSet
export const COMMITTEE_SIZES = NETWORK.committeeSizes
export const SIBLING_SITE = NETWORK.sibling
export const MEMBERS = NETWORK.members
export const GATES = NETWORK.gates

/** IPFS reads go through this gateway (the same on both networks: polls' metadata is pinned the same way). */
export const IPFS_GATEWAY: string = (env.VITE_IPFS_GATEWAY || DEFAULT_HOSTS.ipfsGateway).replace(/\/?$/, '/')
export const WALLETCONNECT_PROJECT_ID: string | undefined = env.VITE_WALLETCONNECT_PROJECT_ID || undefined

/** The landing page's polls, in order, and the polls this site does not show (`src/curation.ts`). */
const hiddenPollIds = new Set(parsePollIds('VITE_HIDDEN_POLLS', env.VITE_HIDDEN_POLLS).map(String))
export const isHiddenPoll = (id: bigint) => hiddenPollIds.has(id.toString())
/** Without the hidden ones, and those of a pilot this build does not have. */
export const FEATURED_POLLS: readonly PollRef[] = parsePollRefs('VITE_FEATURED_POLLS', env.VITE_FEATURED_POLLS).filter(
  ({ path, id }) => (path === 'poll' ? !isHiddenPoll(id) : (path === 'list' ? MEMBERS : GATES) !== undefined),
)
export const isFeaturedPoll = (id: bigint) => FEATURED_POLLS.some((poll) => poll.path === 'poll' && poll.id === id)

/** The config id a request of this parameter set and committee size must expect; throws for a combination Interfold has no id for. */
export function cryptoConfigId(paramSet: number, committeeSize: number): Hex {
  const id = NETWORK.cryptoConfigIds[`${paramSet}:${committeeSize}`]
  if (!id) throw new Error(`Interfold has no crypto configuration for parameter set ${paramSet} with committee size ${committeeSize}.`)
  return id
}
/** CRISP ignores it on-chain; the server and runner read their own configuration. */
export const COMPUTE_PROVIDER_PARAMS = '{"name":"OpenVM","parallel":false,"batch_size":4}'
