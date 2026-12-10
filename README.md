# CRISP Signal

A demo signalling app for institutions on the running Sepolia and Aztec testnets. Organisers create
polls on Ethereum; voters prove eligibility with [ZKPassport](https://zkpassport.id) (one passport or
national ID card, one vote) and cast secret ballots on Aztec through
[CRISP](https://github.com/theinterfold/CRISP) on the Interfold. Only the final tally is ever
decrypted. Results are signals: nothing is executed on-chain.

```
contracts/   Foundry: CrispSignalAztec, the poll board on Sepolia
app/         Vite + React front end
```

## How it fits together

```mermaid
sequenceDiagram
  participant O as Organiser (Sepolia wallet)
  participant B as CrispSignalAztec
  participant I as Interfold
  participant P as CRISPAztecProgram (L1)
  participant K as Keeper
  participant A as CRISP contract (Aztec)
  participant V as Voter (browser, no wallet)
  participant S as CRISP server
  O->>B: createPoll(metadata CID, options, window, age, nationality, mock IDs)
  B->>I: request E3 (program P, customParams)
  I->>P: validate → round message to Aztec
  K->>A: open the round, relay the committee key
  V->>A: register(ZKPassport compressed proof bound to the voter's Aztec account) + slot
  V->>S: ciphertext, staged and attested
  V->>A: cast(ballot proof, attestation)
  A-->>P: after the epoch is proven: input root (via the Aztec outbox)
  I-->>P: tally decrypted by the committee
```

- **Poll board** (`CrispSignalAztec`, Sepolia) requests the poll's E3 from the Interfold with the
  Aztec CRISP program, passing `abi.encode(numOptions, 1, minAge, allowMockDocuments,
  nationalityMode, countries, nationalityCommitment)`. It is the E3 requester, so it pulls the Interfold
  fee from the creator and forwards any refund of a failed round (`claimRefund`). The metadata CID and a
  poll list live in the board.
- **Eligibility rules** are fixed per poll: a minimum age (up to 99) and a nationality rule, none, only
  these countries, or all but these (1 to 200 ICAO alpha-3 codes, picked in the create page; mock
  documents carry `ZKR`). The program announces them in its `RoundRules` event and the poll page shows
  them from the E3's custom parameters. The contract verifies proofs against
  ZKPassport's Poseidon2 commitment to the country list, which Ethereum cannot recompute: the create
  page computes it with `nationalityCommitment` of `@crisp-e3/aztec`, and the poll page recomputes it
  from the announced list and refuses to register voters on a mismatch.
- **Registration** needs a ZKPassport app whose proofs are made with Aztec 6's prover (bb 6), at the
  circuits release the contract verifies. The browser makes an Aztec account (kept in
  `localStorage`), asks the ZKPassport app for a `compressed` proof for the contract's domain
  (`poll.theinterfold.com`), the round's scope (`scopeOf(e3Id)`), the age and nationality rules, and
  the Aztec account bound into the proof, then proves and sends
  `register` / `register_with_age` / `register_with_nationality` / `register_with_age_and_nationality`
  in the browser. Fees are paid by Aztec's SponsoredFPC, so voters need no wallet and no gas.
  Each document registers once per poll. The ZKPassport registry was upgraded on 2 Dec 2025, so registration passes
  the artifact of the deployed build (`app/src/lib/zkpassport-registry/`, pinned to a zkpassport-packages commit)
  instead of the one `@zkpassport/aztec` 0.1.0-beta bundles. The CrispAztec of the board (CRISP PR #27) differs from what `@crisp-e3/aztec` 0.29.0 bundles in its class and in the proof capsule (`vk ‖ proof ‖ public_inputs ‖ circuit_version`), so `app/src/lib/register.ts` connects with its vendored artifact and builds that capsule.
  The Aztec engine (PXE, account, contract) starts in the background when the app opens; registration shows the step it is on.
  The registered slot is an EVM key made for this poll and kept in `localStorage`, so the voter's
  account and the slot are not linked on chain.
- **Metadata** (title, organisation, description, option labels) is pinned to IPFS by the app's
  `/api/pin` function (`app/api/pin.ts`), which holds the Pinata key server-side and pins only
  well-formed poll documents; the board stores the CID.
- **Voting** uses `@crisp-e3/sdk`: the committee key comes from the CRISP server and is checked
  against the key commitment on Aztec, the ballot is proved in the browser (the three base proofs:
  two encryption proofs and the ballot proof, with no aggregation; the Aztec contract verifies them
  itself and checks the ballot is encrypted to the key it stored, and the proofs never leave the
  device), staged with the CRISP server, which attests availability, and cast on Aztec. Voters can
  recast; the latest ballot counts. The app keeps each ciphertext it cast, because the server only
  indexes a ballot once Aztec has proven its epoch and a revote has to build on the latest one.
- **Staging passes**: before attesting a ciphertext the server checks a zero-knowledge *staging
  pass*, made in the browser with the voter's own slot key: it proves the sender holds the key of some
  registered slot, without saying which, and reveals a one-time tag, so each slot key can stage at most
  `staging_max_requests` ciphertexts per poll (votes and masks together; the app keeps the counter in
  `localStorage`). Outsiders cannot fill the server's storage. If the server has not seen the census
  root yet (a registration just landed), the app waits about 6 s and retries once with a fresh pass.
- **Masks**: any registered voter can add an unsigned all-zero ballot to a uniformly random registered
  slot, or to their own. The circuit adds it to the slot's current ciphertext, so no choice changes, but on Aztec
  it is indistinguishable from a vote or a re-vote, which makes vote receipts unreliable.
- **Results** are 1-2 hours slower than on Ethereum alone: after voting closes, the round's input root
  reaches Ethereum only once Aztec has proven the epoch (the program waits at least its
  `remoteFinalityWindow`, 3 hours on the current deployment, inside the Interfold's compute window);
  then the tally is computed and decrypted. The app reads the tally from the program's `decodeTally`
  and a poll's status from Ethereum plus Aztec's public logs. While waiting, the poll page lists
  what is known: the round closed on Aztec (the `RoundClosed` log), the input root on Ethereum (the
  program's `InputRootSubmitted` event) and the compute, with an *estimated* time for the root
  (close + 1-2 hours) until it lands.

## Contracts

```sh
cd contracts
forge build
forge test                                                  # unit tests
SEPOLIA_RPC_URL=https://ethereum-sepolia.publicnode.com \
CRISP_AZTEC_PROGRAM=0x... forge test                        # + Sepolia fork test
```

The fork test creates polls (with and without a nationality rule) through the board on a Sepolia fork and
checks the E3 each requests and the round the program opens.

Deploy (needs a funded Sepolia key and the Aztec CRISP program from crisp-aztec's Sepolia deployment):

```sh
CRISP_AZTEC_PROGRAM=0x... \
forge script script/Deploy.s.sol --rpc-url sepolia --broadcast --skip-simulation --private-key $PRIVATE_KEY
```

`--skip-simulation` is required: Sepolia now prices contract creation far above what forge's local
simulation charges, so a simulated gas limit runs out. With the flag, forge uses the node's
`eth_estimateGas`. The constructor checks the program is bound to the same Interfold as the board.

After changing the contracts, regenerate the app's ABI from `contracts/out` into
`app/src/lib/contracts.generated.ts`.

## App

```sh
cd app
npm install             # @crisp-e3/sdk and @crisp-e3/aztec 0.29.0 from npm
cp .env.example .env    # set VITE_BOARD_ADDRESS and PINATA_JWT
npm run dev             # http://localhost:5180
npm run build
```

The app uses `@crisp-e3/sdk` and `@crisp-e3/aztec` 0.29.0 from npm. The ZKPassport round client (`CrispAztec`,
`nationalityCommitment`) comes from the `@crisp-e3/aztec/passport` entry; `package.json` overrides `@crisp-e3/sdk` so
both packages share one copy. `npm run build` can need a larger heap: `NODE_OPTIONS=--max-old-space-size=8192`.

| Variable | Purpose |
|---|---|
| `VITE_BOARD_ADDRESS` | Deployed `CrispSignalAztec` (required). Sepolia testnet: `0x9a4cFc4df48328c5c7212C88984BD75D8281A869` (redeployed empty on 2026-12-10; the CRISP program is on Avail data availability since 2026-12-04), whose CrispAztec (CRISP PR #27) verifies a proof bound to the account and the network, so set `VITE_ZKPASSPORT_AZTEC_NETWORK=aztec_testnet` with it |
| `VITE_SEPOLIA_RPC_URL` | Ethereum reads |
| `VITE_CRISP_SERVER_URL` | Hosted CRISP server in Aztec mode (`https://private-crisp.theinterfold.com/aztec`): committee key and ciphertext staging |
| `VITE_AZTEC_NODE_URL` | Aztec testnet node (default `https://aztec-testnet.drpc.org`) |
| `VITE_AZTEC_EXPLORER_URL` | Block explorer Aztec transactions and contracts link to (default `https://testnet.aztecscan.xyz`, Aztec-Scan's testnet instance: `/tx-effects/<hash>`, `/contracts/instances/<address>`) |
| `VITE_ZKPASSPORT_DOMAIN` | ZKPassport domain of the Aztec contract (default `poll.theinterfold.com`) |
| `VITE_ZKPASSPORT_AZTEC_NETWORK` | optional: `aztec_testnet` or `aztec`. Unset (default), the proof is bound to the voter's account only. It must match the deployed CRISP Aztec contract: the one of the board above needs `aztec_testnet`; older verifiers commit to `user_address` alone and reject a chain-bound proof with "param commitment mismatch" |
| `VITE_IPFS_GATEWAY` | Reads poll metadata |
| `PINATA_JWT` | Server only: `/api/pin` uses it to pin poll metadata. Never bundled |
| `VITE_WALLETCONNECT_PROJECT_ID` | Optional: adds WalletConnect to the wallet modal (poll creators only) |

The Aztec contract's address is read from the board (`CRISP_PROGRAM().l2Program()`), and the CRISP
server's config is checked against it. Only the create page (and a failed poll's
refund, for its creator) uses a wallet: registering, voting, masking and reading results need none, so
the wallet button only shows on the create page.

The pages load what they use: the poll list and the About page need only React and viem (about 0.6 MB of JavaScript);
the create page adds the wallet stack; a poll page loads the Aztec stack, the CRISP SDK and bb.js on demand (the Aztec
SDK and the CRISP SDK are dynamic imports, so even `import`ing `lib/vote.ts` pulls in none of them). The list therefore
reads Ethereum only: its rows no longer show voter and input counts, which come from Aztec's logs on the poll's own page.
When a poll page opens for a poll that is open or about to open it prepares the prover in the background
(`lib/warmup.ts`), once and without proving: the Aztec session (wallet and PXE), the base circuits with bb.js's workers
and 2^21-point SRS (started by computing the circuits' verification keys), and the staging pass's SRS. The vote, mask and
registration flows reuse those objects, so the first proof starts without that wait. Hosting must keep sending the
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers bb.js's threads need.

A poll page (and each card on the list) follows the clock: `lib/clock.ts` sets one timer for the next boundary (voting opens
or closes, otherwise the next minute for countdown labels) and, when a boundary passes, re-renders with the new phase and refetches
the poll, so the page changes from "Opens in ..." to open without a reload. Chain state (round opened, key relayed, closed, root,
result) is refetched every 15 s on a poll page.

The poll page links every transaction and contract it knows of to a public explorer, in a new tab: Aztec ones
(the round's opened, key-published, registration, input and closed transactions, read from the contract's
public logs; the Aztec contract; a voter's own registration, vote and mask transactions) to `VITE_AZTEC_EXPLORER_URL`,
Ethereum ones (poll creation, the board, program and creator) to Sepolia Etherscan.
The creation transaction is not stored on the board: the app finds the block by the poll's `createdAt` timestamp and reads
the `PollCreated` event from it.

`npm run dev` serves `/api/pin` through a Vite middleware, the same handler Vercel runs in
production. Hosting must send `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` (the browser prover needs `SharedArrayBuffer`); the dev
and preview servers already do, and `app/vercel.json` sets them on Vercel along with the SPA
rewrite. Everything the page fetches must allow it (CORS), including the Aztec node and the CRISP
server.

Creating a poll costs the Interfold fee in Sepolia MockUSDC (about 22 USDC for a one-day poll with
the Minimum committee); the create page links the testnet faucet. A poll's voting window must open
after the committee's key setup (about 40 minutes) and last at least an hour.

Voting is real in-browser proving (Aztec private kernel proofs, then the ballot's two base proofs (encryption and ballot rules)): expect a
minute or more per transaction, and keep the tab open. So is registering.

## Limits

- Eligibility is per document: a person with two qualifying documents can register twice.
- Registration needs a ZKPassport app whose proofs are made with Aztec 6's prover (bb 6), at the circuits release the contract
  verifies (see `circuitsVersion` in the deployment).
- Verification trusts ZKPassport's circuits and its certificate registry on Aztec, which ZKPassport administers.
- Polls that accept mock IDs (dev mode) are open to anyone.
- The Aztec account and the slot keys live in the browser's `localStorage`: clearing it forfeits a
  registration. The poll page offers a backup download.
- Masks are opt-in: they protect only as far as voters actually submit them.
- The Sepolia CRISP deployment uses a mock compute verifier; data availability is Avail Turing, bridged by VectorX.

## Current Sepolia deployment

Interfold `0.20.0` on Sepolia: Interfold [`0x5611c8aa517FE57D05229Ff94eA37E88b1b8FDDB`](https://sepolia.etherscan.io/address/0x5611c8aa517FE57D05229Ff94eA37E88b1b8FDDB),
fee token MockUSDC `0xE2e534F7Cb95777eD870CDCaCb80B1E9E2aD555B`, faucet `0x1B4340A65BB669267BF5DE37385B139987C3F09c`. Parameter set 4
(`insecure-64`), committee of three (`Minimum`). A request names the crypto config id of its parameter set and committee size
(`cryptoConfigId` in `app/src/config.ts`).

| App | `CrispSignalAztec` | `CRISPAztecProgram` | Aztec CRISP contract |
|---|---|---|---|
| https://poll.theinterfold.com | [`0x9a4cFc4df48328c5c7212C88984BD75D8281A869`](https://sepolia.etherscan.io/address/0x9a4cFc4df48328c5c7212C88984BD75D8281A869) | [`0xA2b8C15F4CC09ad61Bd10f5C4573A1327a3D2986`](https://sepolia.etherscan.io/address/0xA2b8C15F4CC09ad61Bd10f5C4573A1327a3D2986) | `0x303cce3a1918fa9da88ce6ee49cd1a3b288c048a1e0254d19bfa3946d07de0bc` (Aztec testnet) |

The Aztec contract verifies ZKPassport circuits 0.23.0 (`zkpassport_version` `0x17 << 224`).
