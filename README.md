# CRISP Signal

A signalling app for institutions, built for two networks: a testnet demo on Sepolia and the Aztec testnet
([poll-testnet.theinterfold.com](https://poll-testnet.theinterfold.com)) and production on Ethereum mainnet and Aztec mainnet
([poll.theinterfold.com](https://poll.theinterfold.com)); see [Two sites, two builds](#two-sites-two-builds). Organisers create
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
  poll list live in the board. The app does not show that list: polls are unlisted, creators share a poll's
  link, and the home page shows only the polls the operator features (`VITE_FEATURED_POLLS`). Unlisted is
  not private: anyone can read every poll from the board.
- **Eligibility rules** are fixed per poll: a minimum age (up to 99) and a nationality rule, none, only
  these countries, or all but these (1 to 200 ICAO alpha-3 codes, picked in the create page; mock
  documents carry `ZKR`). The program announces them in its `RoundRules` event and the poll page shows
  them from the E3's custom parameters. The contract verifies proofs against
  ZKPassport's Poseidon2 commitment to the country list, which Ethereum cannot recompute: the create
  page computes it with `nationalityCommitment` of `@crisp-e3/aztec`, and the poll page recomputes it
  from the announced list and refuses to register voters on a mismatch.
- **Registration** needs a ZKPassport app whose proofs are made with Aztec 6's prover (bb 6), at the
  circuits release the contract verifies. The browser makes a fresh throwaway Aztec account
  for this registration (never stored), asks the ZKPassport app for a `compressed` proof for the contract's domain
  (`poll-testnet.theinterfold.com` on the testnet), the round's scope (`scopeOf(e3Id)`), the age and nationality rules, and
  the Aztec account bound into the proof, then proves and sends
  `register` / `register_with_age` / `register_with_nationality` / `register_with_age_and_nationality`
  in the browser. Fees are paid by Aztec's SponsoredFPC on the testnet (or by our own fee payer there too, when `VITE_FEE_FPC_ADDRESS` is set) and by our own fee payer on mainnet (see [FEES.md](FEES.md)), so voters need no wallet and no gas.
  Each document registers once per poll. The ZKPassport registry was upgraded on 2 Dec 2025, so registration passes
  the artifact of the deployed build (`app/src/lib/zkpassport-registry/`, pinned to a zkpassport-packages commit)
  instead of the one `@zkpassport/aztec` 0.1.0-beta bundles. The CrispAztec of the board (CRISP 0.31.0, class `0x1893…85fc`) is the class `@crisp-e3/aztec` 0.31.0 inlines (the capsule is the SDK's `registrationCapsule`), so `app/src/lib/register.ts` still connects with its vendored artifact and checks the class.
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
  recast; the latest ballot counts. A new input has to build on the slot's latest one, so the app fetches that
  ciphertext **by its hash** from the CRISP server as soon as the input is in a block, for every input alike:
  `GET /availability/objects/{0x hash}?e3_id={decimal e3 id}` (CRISP #69; 200 `application/octet-stream`, anything else means "not
  available"), checked against the hash Aztec logged, under a 30 s timeout and a 1 MiB cap read as a stream. When that is not a 200,
  the app **always** also asks `state/previous-ciphertext` (the proven head), whatever it holds itself, and then uses whichever copy matches the
  hash, its own included, so a re-vote and a mask make the same requests however the server answers (a server that picks which requests
  fail cannot tell them apart). The newest ciphertext the browser wrote to each slot is kept in IndexedDB, keyed by poll and slot (the
  voter's own slot keeps its entry when they mask someone else's). With CRISP 0.31.0 the head is the end of the slot's chain of *usable*
  entries (bytes that re-commit to the logged commitment, `reproducesCommitment`), so the bytes of every entry the rule has to judge are
  read in that same order (hash, proven head, own copy); when one cannot be read the head is open and the app asks the voter to try
  again (`SlotHeadUnavailable`), never guessing a parent. `cast` carries the slot's latest committed input as its guard
  (`lastSeenPlusOne`), so a lost race reverts and is retried; after the send the app reports whether the tally counts the input
  (`head`), still counts it through a later one (`superseded`), or ignores it (`dropped`: cast again). The committee key commitment the
  ballot is checked against before staging is read from Ethereum through the app's own endpoint (`getL1CommitteeKeyCommitment`). An entry is dropped only for a reason about that input: it was the parent
  a newer cast of this browser extended, the attempt lost the race for the slot, Aztec shows it superseded, or the poll closed; never "all
  the others", so another tab's newer head or unfinished cast survives. Entries an earlier version kept in localStorage are verified and
  moved to IndexedDB first, and deleted from localStorage only once the store has them.
- **Staging passes**: before attesting a ciphertext the server checks a zero-knowledge *staging
  pass*, made in the browser with the voter's own slot key: it proves the sender holds the key of some
  registered slot, without saying which, and reveals a one-time tag, so each slot key can stage at most
  `staging_max_requests` ciphertexts per poll (votes and masks together; the app keeps the counter in
  `localStorage`). Outsiders cannot fill the server's storage. What the app does with the server's refusals
  (`app/src/lib/stagingRetry.ts`, as `stageWithNextPass` of CRISP):

  | Refusal | Spent? | The app |
  | --- | --- | --- |
  | census root not seen yet (a registration just landed) | no | resends the same pass every 5 s for 3 minutes |
  | census root superseded (someone registered since) | no | reads the census again and proves only the pass again, same counter, at most 3 times |
  | pass already used | yes | proves with the next counter |
  | rate limited (429) | no | resends the same pass after 5 s doubling to 60 s, for 5 minutes |
- **Masks**: any registered voter can add an unsigned all-zero ballot to a uniformly random registered
  slot, or to their own. The circuit adds it to the slot's current ciphertext, so no choice changes, but on Aztec
  it is indistinguishable from a vote or a re-vote, which makes vote receipts unreliable. The next ballot of the masked voter builds on
  the mask, so masking a *random* voter can delay them (until the server serves the mask's bytes by hash, normally at once, or, if it
  cannot, until Aztec proves the epoch: one to two hours): the page says so and asks for confirmation. Masking one's own slot delays nobody.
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

The board's third constructor argument, `allowMockDocuments`, is immutable and decides whether `createPoll` accepts a poll for
ZKPassport mock documents (which anyone can generate). It is true on testnet boards and false on a production board, which then
reverts with `MockDocumentsNotAllowed`, so a mock-document poll cannot exist on mainnet; the constructor itself refuses `true`
on chain id 1 (`MockDocumentsOnMainnet`), so no mainnet board can be deployed that allows them. The app reads `ALLOW_MOCK_DOCUMENTS()` from
the board to decide whether the create page offers the option (the Sepolia board `0x9a4c…` predates the flag, has no such function and
allows mocks). Registration takes a poll's eligibility from the round on Aztec (`get_round`), refusing a poll whose round differs from what
Ethereum announced.

**Poll details.** `createPoll` accepts only a metadata CID the web app can check against what a gateway returns: CIDv1, base32, `raw` codec,
sha2-256 (`bafkrei…`, 59 characters, canonical encoding, what Pinata gives these documents). Any other form reverts with
`InvalidMetadataCid`, so no poll can exist whose labels the app would refuse to show (and so refuse to take a ballot for).

**Refunds.** The board is the E3's requester, so a failed poll's refund and, in a rare edge case, a payment Interfold sends straight to the
requester (a round that completes with no active committee node left) reach the board, not the creator. At `createPoll` the board stores
the refund manager Interfold snapshotted for the E3 (`refundManagerOf(pollId)`), the ciphernode registry that holds its committee (`registryOf(pollId)`), the fee paid (`feePaid(pollId)`) and the most Interfold
can pay the requester directly (`directPaymentCap(pollId)`: the fee less the flat randomness fee Interfold's treasury keeps, read from
`getPricingConfig()` in the request's own transaction, or the whole fee if that struct has another shape), so `claimRefund` works even if
the DAO later replaces the Interfold's refund manager. `recoverDirectPayment(pollId)` lets the creator take that direct payment: only for a
`Complete` E3 whose committee has **no active node** in the registry stored for the poll, so a registry the DAO replaces later changes nothing (a round that paid its nodes never paid the requester, so a normally
completed poll is refused with `CommitteeNotEmpty`), at most `directPaymentCap - returned` (`returned` counts refunds already forwarded),
never more than the board's balance. Two polls that both qualify are both made whole, each for the exact amount Interfold paid for it.
The board cannot see the transfer itself, so one case it cannot rule out: every remaining member of a committee expelled *after* a normal
settlement would make that poll qualify, and its creator could take up to the cap from a stray that belongs to another poll. Boards deployed before
this change keep `claimRefund`, which asks the Interfold's *current* refund manager (so a replaced manager strands a failed poll's refund),
and have no stored manager, `feePaid`, `directPaymentCap`, `recoverDirectPayment` or CID check.

Deploy (needs a funded key and the Aztec CRISP program of the network). The script picks the Interfold and the flag from the chain:
Sepolia gets the Sepolia Interfold and `allowMockDocuments = true`, Ethereum mainnet gets the mainnet Interfold and `false`, any other chain
is refused.

```sh
CRISP_AZTEC_PROGRAM=0x... \
forge script script/Deploy.s.sol --rpc-url sepolia --broadcast --skip-simulation --private-key $PRIVATE_KEY
```

`--skip-simulation` is required: Sepolia now prices contract creation far above what forge's local
simulation charges, so a simulated gas limit runs out. With the flag, forge uses the node's
`eth_estimateGas`. The constructor checks the program is bound to the same Interfold as the board.

**Mainnet.** The board constructor reverts `InvalidConfiguration` unless the program has code and its `interfold()` is the mainnet
Interfold `0x28cF…c715`, so deploy the board only after the DAO has executed `registerE3Program(program)` and the program's owner has
run `bindInterfold` (CRISP `pnpm wire:bind`). It reverts `MockDocumentsOnMainnet` for `allowMockDocuments = true`, and the script
never passes it on chain 1. Rehearsed on an anvil fork of mainnet (program deployed, registered by the impersonated DAO executor and
bound; the script, run without `--broadcast` first, simulates fine on a chain-id-1 node, so `--skip-simulation` is not needed there):

```sh
cd contracts
# Dry run: simulates the deployment and prints the board address, sends nothing.
CRISP_AZTEC_PROGRAM=0x<program> forge script script/Deploy.s.sol --rpc-url $MAINNET_RPC_URL --private-key $DEPLOYER_KEY
# Send (add --broadcast; use --ledger or --account instead of --private-key if the deployer is a hardware or keystore account).
CRISP_AZTEC_PROGRAM=0x<program> forge script script/Deploy.s.sol --rpc-url $MAINNET_RPC_URL --broadcast --private-key $DEPLOYER_KEY
```

Then check `cast call <board> 'ALLOW_MOCK_DOCUMENTS()(bool)'` is `false`, `INTERFOLD()` is `0x28cF63B459e6218C69EA97ea7D90541cf648c715`
and `CRISP_PROGRAM()` is the program, and verify the source:
`forge verify-contract <board> src/CrispSignalAztec.sol:CrispSignalAztec --chain 1 --constructor-args $(cast abi-encode 'c(address,address,bool)' 0x28cF63B459e6218C69EA97ea7D90541cf648c715 <program> false)`.

After changing the contracts, regenerate the app's ABI from `contracts/out` into
`app/src/lib/contracts.generated.ts`.

### Voter-list polls (testnet pilot)

`CrispSignalMembers` is a second board, on Sepolia only, for polls where a fixed list of Ethereum addresses can vote. Its polls run on
Aztec like the others, on a program of their own (`CRISPAztecListProgram`, `CrispAztecList`). Nobody registers: a voter signs the
encrypted ballot with the listed wallet, and the browser casts it on Aztec.

- **The creator picks the voters**: any addresses ("Custom list"), or the Session community: node operators (all, or those running at least N nodes), people who stake in a
  node without running one (optionally above a minimum stake), only the people of chosen nodes, extra addresses, or a mix. Each
  address gets one vote, whatever the groups it is in, unless the creator gives operators **one vote per node**. The list then says how
  many votes each address has, the root covers it, and the poll page checks it against Session's contract. The total stays the only
  thing published, but few and unequal weights can show how a large operator voted. A poll that also asks for an ID has one vote per person.
- **The poll page says who is on a list by itself.** The nodes, operators and stakers are read from Session's contract on
  Arbitrum at one block and shipped with the app (`app/src/data/sessionNodes.json`). Anything else on a
  list is shown as added by the creator.
- **The root decides who can vote, IPFS only carries the addresses.** The board puts the Merkle root of the voters in the request, the
  program sends it to Aztec, and the Aztec contract checks every ballot against it. No server posts it. The voter's browser rebuilds
  the root from the addresses and refuses a list that does not match. If the list cannot be downloaded nobody can vote, so the create
  page reads it back from the gateway before the creator pays.
- **The choice is secret, the address is not.** Anyone can see which addresses have a ballot. A mask looks like a ballot, so
  one on an address does not prove its owner voted. The CRISP server sees more: the wallet signs the request to store a ciphertext, so
  the server can tell who put a mask on another address.
- **A voter's wallet signs twice**: the ballot, and the request to store it with the CRISP server. Voting costs no gas.
- **Contract wallets cannot vote**: the ballot needs an ECDSA signature by the listed address.
- **The app does not trust the server's key.** It checks the committee key against the commitment on Ethereum before a ballot leaves the
  browser.
- **Lists hold up to 5,000 addresses** in the app: 220 kB, which IPFS keeps in one block, so the browser can check it against its
  CID. A poll costs the same gas whatever its size, and its list never changes.
- **A failed round's refund** can be claimed once Interfold's window for penalising its nodes has passed. The app settles the
  round (`processE3Failure`) first when nobody has.

It needs a CRISP server and a keeper of its own (`PROGRAM_KIND=aztec-list`, `CRISP_AZTEC_KIND=list` in the CRISP repo), because each
serves one program.

```bash
cd contracts
node scripts/session-nodes.mjs snapshot   # reads nodes, operators and stakers from Arbitrum into the app
node scripts/session-nodes.mjs check      # reads the same block again and compares
CRISP_AZTEC_LIST_PROGRAM=0x<program> forge script script/DeployMembers.s.sol --rpc-url sepolia --broadcast --private-key $PRIVATE_KEY
```

A testnet build has these polls when `VITE_MEMBERS_BOARD_ADDRESS` names the board (`app/.env.example`). They are at `/list/<id>`,
numbered apart from the main board's.

### Polls with gates (testnet pilot)

`CrispSignalGated` is a third board, on Sepolia only. A poll names 1 to 4 **gates**: Aztec contracts that decide who may vote. A voter
passes all of them once, to register a voting key made for the poll, and then votes with that key. The site knows two gates, an ID
checked with ZKPassport and a voter list, and its create page offers them together ("Both").

- **Anyone can add a gate** without changing CRISP or the board: a gate is a contract with one private function. How to write one is in the CRISP repo
  (`extensions/aztec/contracts/README.md`, "Writing a gate"). For this site to explain a gate and pass it, add it in the three places the head of
  `app/src/lib/gates.ts` names. A poll with a gate the site does not know is shown, but nobody can register for it here.
- **Gates are fixed when the poll is requested**, and reach Aztec with the request from Ethereum. What the creator says of a gate (the ID
  rules, the list's CID) is only shown if it gives the setting the gate checks.
- **An address on a voter list is public, a document is not.** The list gate leaves a mark that anyone with the list can match to an
  address, and it is in the transaction that registers the voting key. So anyone can see which addresses registered and with which
  key, and when that key has a ballot or a mask on it. The ID gate reveals nothing about who registered.
- **The voting key lives in the voter's browser**, with the same backup as in the main board's polls.
- The site offers mock IDs when the main board accepts them, so the ID gate has to be deployed with the same setting.

It needs a CRISP server and a keeper of its own (`PROGRAM_KIND=aztec-gated`, `CRISP_AZTEC_KIND=gated` in the CRISP repo).

```bash
cd contracts
CRISP_AZTEC_GATED_PROGRAM=0x<program> forge script script/DeployGated.s.sol --rpc-url sepolia --broadcast --private-key $PRIVATE_KEY
```

A testnet build has these polls when `VITE_GATES_BOARD_ADDRESS`, `VITE_ID_GATE_ADDRESS` and `VITE_LIST_GATE_ADDRESS` are set
(`app/.env.example`). They are at `/gated/<id>`, numbered apart from the other boards'.

## App

```sh
cd app
npm install             # @crisp-e3/sdk 0.31.0 from npm, @crisp-e3/aztec from app/vendor until its voter-list and gated clients are published
cp .env.example .env    # set PINATA_JWT; the testnet defaults are today's testnet deployment
npm run dev             # http://localhost:5180
npm run build
```

### Two sites, two builds

One build serves one network, chosen at build time by `VITE_NETWORK` (`src/config.ts` holds every value that differs):

| | `VITE_NETWORK=testnet` (default) | `VITE_NETWORK=mainnet` |
|---|---|---|
| Site | poll-testnet.theinterfold.com (Vercel project `crisp-signal-testnet`) | poll.theinterfold.com (Vercel project `crisp-signal`, once mainnet is ready) |
| Ethereum | Sepolia, Interfold `0x5611…FDDB`, board `0x9a4c…A869` | mainnet, Interfold `0x28cF…c715`, the mainnet board |
| Aztec | testnet node, ZKPassport network `aztec_testnet` | mainnet node (`aztec-mainnet.drpc.org`), ZKPassport network `aztec` |
| BFV parameters | insecure-64 (set 4) | secure-8192 (set 3), the small committee (19 ciphernodes), crypto config `0x41d2…c891` |
| Fee | the Interfold's token, faucet on the create page | USDS, no faucet |
| Mock documents | offered on the create page when the board allows them | never: no option, no wording, and the mainnet board refuses them |
| Notice bar | "Testnet demo" bar with a link to production | none; the footer links to the testnet |

The testnet build needs no variable beyond `PINATA_JWT` (server side). A mainnet build needs the deployments that are not made yet, named
`VITE_MAINNET_*` so a testnet `.env` can never leak into it, and **fails at build time** listing every one that is missing:

```
$ VITE_NETWORK=mainnet npm run build
Error: VITE_NETWORK=mainnet cannot be built yet, the mainnet deployment is incomplete:
  - VITE_MAINNET_BOARD_ADDRESS is not set: it is the CrispSignalAztec board deployed on Ethereum mainnet (...).
  - VITE_MAINNET_CRISP_SERVER_URL is not set: it is the CRISP server in Aztec mode that serves mainnet rounds.
  - VITE_MAINNET_FEE_FPC_ADDRESS is not set: it is the CrispFpc deployed on Aztec mainnet, which pays voters' fees (...).
  - VITE_MAINNET_ZKPASSPORT_DOMAIN is not set: it is the domain the mainnet CrispAztec contract on Aztec was deployed with (...).
  - VITE_MAINNET_CRISP_PROGRAM_ADDRESS is not set: it is the CRISPAztecProgram on Ethereum mainnet the board requests rounds from: ...
  - VITE_MAINNET_CRISP_AZTEC_ADDRESS is not set: it is the CrispAztec instance on Aztec mainnet that program is wired to ...
  - VITE_MAINNET_L1_RPC_URL is not set: it is an Ethereum mainnet JSON-RPC endpoint (https) that the CRISP server operator does not run ...
```

On Vercel, the production site's project sets `VITE_NETWORK=mainnet` and the `VITE_MAINNET_*` variables; the testnet project sets
`VITE_NETWORK=testnet` (with the unprefixed testnet variables below).

The app uses `@crisp-e3/sdk` and `@crisp-e3/aztec` 0.31.0 from npm. The ZKPassport round client (`CrispAztec`,
`nationalityCommitment`) comes from the `@crisp-e3/aztec/passport` entry; `package.json` overrides `@crisp-e3/sdk` so
both packages share one copy. `npm run build` can need a larger heap: `NODE_OPTIONS=--max-old-space-size=8192`.

The mainnet Vercel project (`crisp-signal`, domain `poll.theinterfold.com`) needs exactly these variables; the build fails, naming each
one, if a required one is missing or malformed (an optional URL that is set, including `VITE_MAINNET_L1_RPC_URL`, must be `https://`). Vercel runs `npm run build`.

| Variable | Scope | Required | Value |
|---|---|---|---|
| `VITE_NETWORK` | build | yes: unset builds the testnet | `mainnet` |
| `VITE_MAINNET_BOARD_ADDRESS` | build | yes | the mainnet `CrispSignalAztec` (after the board deploy above) |
| `VITE_MAINNET_CRISP_SERVER_URL` | build | yes | the mainnet CRISP server in Aztec mode, `https://…` (committee key, staging, fee tickets; mainnet reads Ethereum through the endpoint below, not through it) |
| `VITE_MAINNET_CRISP_PROGRAM_ADDRESS` | build | yes | the mainnet `CRISPAztecProgram` the board requests from (20-byte address): pinned, see "Pinned deployment" |
| `VITE_MAINNET_CRISP_AZTEC_ADDRESS` | build | yes | the mainnet `CrispAztec` instance that program is wired to (32-byte Aztec address): pinned |
| `VITE_MAINNET_L1_RPC_URL` | build | yes | an Ethereum mainnet JSON-RPC endpoint, `https://…`, not run by the CRISP server's operator and on another host than it. It is in the bundle, so use a keyless public endpoint or a key restricted to `poll.theinterfold.com` |
| `VITE_MAINNET_FEE_FPC_ADDRESS` | build | yes | the mainnet `CrispFpc` (32-byte Aztec address) |
| `VITE_MAINNET_ZKPASSPORT_DOMAIN` | build | yes | `poll.theinterfold.com` (what `CrispAztec` is deployed with) |
| `VITE_MAINNET_AZTEC_NODE_URL` | build | no | default `https://aztec-mainnet.drpc.org` |
| `VITE_MAINNET_AZTEC_EXPLORER_URL` | build | no | default `https://aztecscan.xyz` |
| `VITE_IPFS_GATEWAY` | build | no | default `https://gateway.pinata.cloud/ipfs/` |
| `VITE_WALLETCONNECT_PROJECT_ID` | build | no (poll creators only) | a Reown project id that allows `poll.theinterfold.com` |
| `VITE_FEATURED_POLLS` | build | no | comma-separated poll ids the home page shows, in order; unset shows none. On testnet, `list/3` and `gated/3` are voter-list and gated polls. Change it and redeploy to curate |
| `VITE_HIDDEN_POLLS` | build | no | comma-separated poll ids this site does not show, even by link (moderation): no content and no voting here, so hiding an open poll ends voting through this site; the creator of a failed round can still claim the refund. They stay public on chain and IPFS. The list is in the bundle, so anyone can read which ids are hidden |
| `PINATA_JWT` | runtime (the `/api/pin` function), never bundled | yes for poll creation (without it `/api/pin` answers 503) | a Pinata key scoped to `pinJSONToIPFS` |
| `NODE_OPTIONS` | build | recommended | `--max-old-space-size=8192` |

Cross-origin isolation (COOP `same-origin`, COEP `require-corp`, set by `app/vercel.json`) makes the browser refuse every cross-origin
response that lacks CORS. Checked on 2026-12-17 with `curl`, sending `Origin: https://poll.theinterfold.com`:
- `aztec-mainnet.drpc.org`: an `OPTIONS` preflight (`Access-Control-Request-Method: POST`, `Access-Control-Request-Headers: content-type`) answered
  204 with `access-control-allow-origin: https://poll.theinterfold.com`, `allow-methods: POST`, `allow-headers: content-type`; a real `POST` of
  `node_getNodeInfo` answered 200 with `access-control-allow-origin: *`.
- `gateway.pinata.cloud`: a `GET` of a pinned CID (`bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi`, from the IPFS docs, not a poll) answered
  200 with `access-control-allow-origin: *`; an `OPTIONS` preflight (`Access-Control-Request-Method: GET`) answered 204 with `access-control-allow-origin: *`.
  The app's gateway read is a plain `GET` with no custom header, so it needs no preflight. No poll metadata CID was fetched.

This shows CORS only, not a browser run under COEP. A server of ours must send the same. Re-check after changing the node or the gateway.

Every new `CrispAztec` deploy also needs the vendored artifact swapped (`app/src/lib/zkpassport-registry/CrispAztec.json`, see its
README: the app refuses any other class), and a real registration and vote through the site before announcing.

| Variable | Purpose |
|---|---|
| `VITE_NETWORK` | `testnet` (default) or `mainnet`: which network the build serves |
| `VITE_MAINNET_BOARD_ADDRESS`, `VITE_MAINNET_CRISP_SERVER_URL`, `VITE_MAINNET_FEE_FPC_ADDRESS`, `VITE_MAINNET_ZKPASSPORT_DOMAIN`, `VITE_MAINNET_CRISP_PROGRAM_ADDRESS`, `VITE_MAINNET_CRISP_AZTEC_ADDRESS`, `VITE_MAINNET_L1_RPC_URL` | Mainnet build only, required (see above). Optional there: `VITE_MAINNET_AZTEC_NODE_URL` (default `https://aztec-mainnet.drpc.org`), `VITE_MAINNET_AZTEC_EXPLORER_URL` (default `https://aztecscan.xyz`) |
| `VITE_BOARD_ADDRESS` | Testnet build: deployed `CrispSignalAztec` (default Sepolia testnet: `0x1564dA6aF49A18F0a8E394150d3f4f370F82b084` (redeployed with the CrispFpc fee-ticket rollout, domain `poll-testnet.theinterfold.com`; the CRISP program is on Avail data availability since 2026-12-04), whose CrispAztec (CRISP PR #27) verifies a proof bound to the account and the network (the testnet default `VITE_ZKPASSPORT_AZTEC_NETWORK`) |
| `VITE_L1_RPC_URL` | Optional, local development only: Ethereum reads through this endpoint instead of the CRISP server's (see below) |
| `VITE_CRISP_SERVER_URL` | Hosted CRISP server in Aztec mode (`https://private-crisp.theinterfold.com/aztec`): committee key and ciphertext staging |
| `VITE_AZTEC_NODE_URL` | Aztec testnet node (default `https://aztec-testnet.drpc.org`) |
| `VITE_AZTEC_EXPLORER_URL` | Block explorer Aztec transactions and contracts link to (default `https://testnet.aztecscan.xyz`, Aztec-Scan's testnet instance: `/tx-effects/<hash>`, `/contracts/instances/<address>`) |
| `VITE_ZKPASSPORT_DOMAIN` | ZKPassport domain of the Aztec contract (default `poll-testnet.theinterfold.com`) |
| `VITE_FEE_FPC_ADDRESS` | testnet build, optional: a `CrispFpc` on the Aztec testnet (32-byte address). Set, fees are paid through it with the CRISP server's tickets, as on mainnet (the server needs its `FEE_*` variables); unset, Aztec's SponsoredFPC pays (see [FEES.md](FEES.md)). A malformed value fails the build (and the page load). Mainnet uses `VITE_MAINNET_FEE_FPC_ADDRESS`, required |
| `VITE_ZKPASSPORT_AZTEC_NETWORK` | testnet build, optional: `aztec_testnet` (default) or `aztec`. The proof is bound to the voter's account and this network. It must match the deployed CRISP Aztec contract: the one of the board above needs `aztec_testnet`; older verifiers commit to `user_address` alone and reject a chain-bound proof with "param commitment mismatch" |
| `VITE_IPFS_GATEWAY` | Reads poll metadata and voter lists |
| `PINATA_JWT` | Server only: `/api/pin` uses it to pin poll metadata and voter lists. Never bundled |
| `VITE_WALLETCONNECT_PROJECT_ID` | Optional: adds WalletConnect to the wallet modal (poll creators only) |

**Ethereum reads.** *Mainnet:* every read (the board, the program, the Interfold's E3 with its committee key commitment, the round, the
tally) goes through `VITE_MAINNET_L1_RPC_URL`, an endpoint the CRISP server's operator does not control, because the server must not be
the app's only view of Ethereum: whoever answered for it could name another Aztec contract and committee key, read the ballots staged with
it and show any result. Even so the build pins the `CRISPAztecProgram` and the `CrispAztec` instance (see "Pinned deployment"), and
refuses a board, an E3 or a program that names others. *Testnet* (a demo, not hardened this way): the public client and wagmi's read
transport use `<server URL>/chain/rpc`,
a read-only, allowlisted JSON-RPC endpoint, so the bundle carries no RPC key (and `VITE_SEPOLIA_RPC_URL` is gone). The server answers only
for the contracts in its `INDEX_CONTRACTS` (and Multicall3 calls whose targets are all among them), so the server of a network must list
every contract the app reads: **the board, the CRISP program, the Interfold, the ciphernode registry and the fee token** (testnet also the
faucet, for the create page's gas estimate). (Mainnet does not use this endpoint, so its server's `INDEX_CONTRACTS` no longer matters to the app.) The app calls `eth_call` (also inside `aggregate3`), `eth_getLogs`, `eth_getBlockByNumber`,
`eth_blockNumber`, `eth_chainId`, `eth_getBalance`, `eth_getTransactionCount`, `eth_estimateGas`, `eth_gasPrice`,
`eth_maxPriorityFeePerGas`, `eth_feeHistory`, `eth_getTransactionReceipt` and `eth_getTransactionByHash`, all served. Transactions
are sent by the user's wallet, never through this endpoint.

### Pinned deployment (mainnet)

A mainnet build is made for one `CRISPAztecProgram` and one `CrispAztec` instance (`VITE_MAINNET_CRISP_PROGRAM_ADDRESS`,
`VITE_MAINNET_CRISP_AZTEC_ADDRESS`; the build fails without them). The app reads the program from the board and the Aztec contract from
`program.l2Program()` as before, and refuses to load, vote or register if either differs from its pin (`lib/deployment.ts`), if an E3
names another program, or if the CRISP server's `/voting/remote-input/config` names others. An Aztec address commits to the contract's class
and constructor arguments (availability signer, vk hashes, registry), so with the vendored artifact's class check this fixes the instance.
Both values are known only after the Aztec deploy and the DAO's registration: until then the build cannot be made, and the Vercel
variables stay unset.

ZKPassport dev mode (mock documents) is hard-gated off in a mainnet build (`requestPassportProof` refuses a poll that allows them and never
asks the SDK for dev mode), whatever L1 says.

The Aztec contract's address is read from the board (`CRISP_PROGRAM().l2Program()`), and the CRISP
server's config is checked against it. Only the create page (and a failed poll's
refund, for its creator) uses a wallet: registering, voting, masking and reading results need none, so
the wallet button only shows on the create page.

The pages load what they use: the poll list and the About page need only React and viem (about 0.6 MB of JavaScript);
the create page adds the wallet stack; a poll page loads the Aztec stack, the CRISP SDK and bb.js on demand (the Aztec
SDK and the CRISP SDK are dynamic imports, so even `import`ing `lib/vote.ts` pulls in none of them). The list therefore
reads Ethereum only: its rows no longer show voter and input counts, which come from Aztec's logs on the poll's own page.
When a poll page opens for a poll that is open or about to open it prepares the prover in the background
(`lib/warmup.ts`), once and without proving: the Aztec session (wallet and PXE), the base circuits (for insecure-64 also bb.js's workers
and 2^21-point SRS, started by computing the circuits' verification keys; for a secure-8192 poll only the circuits, since the instance
that computes those keys takes gigabytes and the 128 MiB SRS is fetched with the first proof), and the staging pass's SRS. The vote, mask and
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
after the committee's key setup and last at least the program's `minVotingDuration`. The create page reads the setup time from the
network: the Interfold's randomness request timeout + the registry's sortition window + the DKG window. On Sepolia that is
936 + 180 + 1800 = 2916 s (about 49 minutes); on mainnet it is 3600 + 600 + 21,600 = 25,800 s (7.2 hours), so a mainnet poll
opens at least 25,800 s (plus a 10-minute submission margin) after its creation, and the form starts at 8 hours. After the close, the
compute window is 7 days, the decryption window 6 hours and the whole round at most 30 days (mainnet).

### Hosting and hardening

- **`/api/pin`** (the Pinata key) pins only a poll document, only for a request from the site itself (`Origin` equal to the request's origin
  or listed in `PIN_ALLOWED_ORIGINS`, comma separated, e.g. a preview domain), only as `application/json`, at most 16 kB (a voter list, on testnet only: 256 kB), and at most 10
  per hour per caller and 200 per hour per function instance (`api/_guard.ts`). The limiter lives in memory, so it bounds one instance:
  also add a Vercel Firewall rate-limit rule for `/api/pin` and a usage alert on the Pinata key.
- **Poll details are verified.** The board stores an IPFS CID; the app hashes what the gateway returns and shows it only if it is that
  CID's content (CIDv1 raw sha2-256, `bafkrei…`, what Pinata gives these documents; any other form is refused), and after `/api/pin` it
  checks the CID it got back against the document it sent before the creator pays. Voting waits until the labels are verified and there is one per
  option.
- **Content-Security-Policy**, twice. A production build puts a policy first in the page as a `<meta>` tag (`src/csp.ts`, from the hosts the
  build is configured with): scripts only from the site plus `wasm-unsafe-eval`, workers from the site and `blob:`, `connect-src` only the CRISP
  server, the Aztec node, the Ethereum endpoint, the IPFS gateway, the SRS hosts of bb.js, ZKPassport and WalletConnect. A `<meta>` policy does
  not govern a worker's own script, so `app/vercel.json` also sends a policy as a **header** (the same directives, with a superset of the
  hosts, `https://*.theinterfold.com`, `*.drpc.org`, `ethereum-rpc.publicnode.com`, `gateway.pinata.cloud` and `*.mypinata.cloud`, plus `frame-ancestors 'none'`),
  with `X-Frame-Options`, `nosniff` and `Referrer-Policy: no-referrer`. Both apply, so a page is bound by the narrower. A build whose server,
  node, Ethereum endpoint or gateway the header does not allow **fails at build time**, naming the host: add it to `HEADER_CONNECT_HOSTS` in
  `src/csp.ts` and to the header in `vercel.json` (a test keeps them equal; a host with a non-default port must be listed with its port, as in CSP a wildcard covers the default port only). It exists because the slot keys sit in `localStorage`.
- `vercel.json` runs `npm ci` (the lockfile is npm's; the `packageManager` field is gone).

### Parameter sets

A poll's BFV parameter set (`E3.paramSet`, read from Interfold) names the circuits its ballots are proved with
(`lib/circuits.ts`): set 4 is `insecure-64` (the Sepolia ciphernodes), set 3 is `secure-8192` (production). A
`CrispAztec` deployment pins one pair of verification-key hashes, so it serves the polls of one set; the app checks, right after
proving and before it spends a staging pass, that its proofs' keys hash to what the deployed contract holds. A poll of a set the
app has no circuits for, or of a set other than the one the build's network runs (`PARAM_SET`: 4 on testnet, 3 on mainnet), is refused before
anything is registered or proved.

A secure-8192 ballot is large: its ciphertext is 369 kB (1.3 kB for insecure-64), and the two base proofs take 25 to 40 s and
6 to 8 GB of memory in a desktop browser (measurements below), which no phone's or tablet's browser has. Production voting is
therefore desktop-only: for such a poll the poll page tells phones, tablets (including a phone that asked for the desktop site, which keeps
a finger-only primary pointer) and browsers that report under 8 GB (`navigator.deviceMemory`, Chromium) to open the page in a desktop
browser, and offers them no registration, ballot, mask or warm-up, instead of letting them register and fail while proving. There is no
app to download. After the base proofs the prover's WASM instance is destroyed so the Aztec transaction proof does not run on
top of it.

Measured on an M-series Mac (30 threads, loaded by other jobs, so read the times as upper bounds), production build, cross-origin
isolated, one ballot (vote) = encrypt, the two base proofs, local verification; a staging pass is a further 1.7 to 1.9 s. "Cold" includes
the 128 MiB SRS download and bb.js start; "warm" is a second ballot in the same page:

| Browser | Set | Cold: base proofs | Warm: base proofs | Verify | Peak memory (all browser processes) |
| --- | --- | --- | --- | --- | --- |
| Chrome 158 | insecure-64 | 13 s | | 0.5 s | 2.9 GiB |
| Chrome 158 | secure-8192 | 35 to 36 s | 23 to 28 s | 4.4 to 5 s | 5.7 to 5.8 GiB (largest process 5.1) |
| WebKit (Safari 27.2 engine) | insecure-64 | 11.5 s | | 0.5 s | 3.1 GiB |
| WebKit (Safari 27.2 engine) | secure-8192 | 40 s | 28 to 29 s | 5.3 to 7.4 s | 7.5 to 7.9 GiB (largest process 7.5) |

After `destroyBBApi()` Chrome returned from 5.2 to 1.9 GiB within 20 s (WASM memory is freed when the instance is collected, not at
once). I could not measure a phone's browser: the iOS simulator's Safari did not answer `simctl openurl` on this host. With a 5 to 8 GB
peak a phone's tab is not expected to survive, hence the desktop-only rule.

#### Where a secure-8192 ballot's browser memory goes

Profile of one vote with `app/bench/` (median of 5 to 6 runs per browser, production build, loaded Mac; peak = all processes of the browser, sampled every
250 ms; "stage" = the SDK's `onProgress` boundaries):

| Stage | Chrome 158: peak, duration | WebKit (Safari 27.2): peak, duration |
| --- | --- | --- |
| Encrypt (zk-inputs WASM) | 0.95 GiB, 0.8 s | 0.95 GiB, 0.6 s |
| Witnesses of both circuits (Noir ACVM) | 2.0 GiB, 11 s | 2.0 GiB, 10 s |
| Encryption proof (bb.js, 2^21-point SRS, keys) | 5.4 GiB, 24 s | 5.9 GiB, 19.5 s |
| Ballot proof | 5.2 GiB, 12 s | 6.0 GiB, 11.7 s |
| Idle after the proofs, prover instance still held | 5.3 GiB | 6.2 GiB |
| After `destroyBBApi()` (and, in the bench only, local verification) | 5.2 GiB, falling to 2.3 GiB once collected | 6.2 GiB, falling to 3.5 GiB after the next engine starts |
| Staging pass (own bb.js instance, 2^17 SRS) | 2.3 GiB | 3.6 GiB |

bb.js' WASM memory is capped at 2^16 pages = 4 GiB (wasm32; the browser build has no memory64), so the proofs themselves cannot exceed 4 GiB; the rest of
the peak is the witness engine and zk-inputs memory that stays resident (about 2 GiB before the first proof starts). Measurements of what could lower it:

| Change | Chrome | WebKit |
| --- | --- | --- |
| bb.js threads 1 / 4 / 8 / all (`navigator.hardwareConcurrency`, 30 here) | peak 5.4 / 5.3 / 5.5 / 5.6 GiB; prove 130 / 57 / 90 / 37 s | peak 6.0 / 6.7 / 6.8 / 6.2 GiB; prove 155 / 56 / 40 / 40 s |
| Prove in a short-lived worker, terminated afterwards (so the witness engine and bb.js go with it) | peak 5.4 GiB (vs 5.5), still 5.3 GiB three seconds after the worker ended; prove 48 s (vs 47) | peak 7.3 GiB (vs 6.3); one run in three crashed the page, as did the inline one |
| SRS fetched with the first proof instead of at warm-up (**kept**) | nothing held for visitors who only read the poll | same |

Threads do not move the peak (memory is per instance, not per thread) and only cost time, so bb.js keeps its default. A worker returns nothing sooner and
is worse in WebKit, so it was not adopted. Two things found on the way: the SDK decides "browser or Node" with `typeof window`, so its prover must not be run
inside a Worker as it is (it would take the Node branch and try to cache the 128 MiB SRS in IndexedDB, which Chrome refuses with "serialized keys and/or
value are too large"); and the first run in a page costs the SRS download (about 2 to 3 s here). What remains is structural: a 2^21-gate proof needs a 4 GiB
wasm32 memory, so a lower peak needs a smaller circuit or a native prover, which is why phones and tablets are told to use a desktop browser.

`app/bench/` measures this in a real browser (`npm i --no-save playwright && npx playwright install webkit`; then
`npx vite build -c bench/vite.config.ts`, `npx vite preview -c bench/vite.config.ts` and `node bench/run.mjs chromium|webkit secure-8192`).
`SECURE_PROVING=1 npx vitest run secureBallot` proves and verifies a secure-8192 vote, re-vote and mask in Node, against the verification
key hashes a deployment is configured with (`src/lib/secureBallot.proving.test.ts`).

Voting is real in-browser proving (Aztec private kernel proofs, then the ballot's two base proofs (encryption and ballot rules)): expect a
minute or more per transaction, and keep the tab open. So is registering.

## Limits

- Eligibility is per document: a person with two qualifying documents can register twice.
- Registration needs a ZKPassport app whose proofs are made with Aztec 6's prover (bb 6), at the circuits release the contract
  verifies (see `circuitsVersion` in the deployment).
- Verification trusts ZKPassport's circuits and its certificate registry on Aztec, which ZKPassport administers.
- Polls that accept mock IDs (dev mode) are open to anyone. Only the testnet board can create them.
- The slot keys live in the browser's `localStorage` (no Aztec account is kept): clearing it forfeits a
  registration. The poll page offers a backup download and a restore. A backup carries the staging counters of each poll
  as well as the keys, so a restored browser does not stage with passes the server has already used; restoring never replaces a key
  the browser already holds and never lowers a counter.
- Masks are opt-in: they protect only as far as voters actually submit them.
- **Who sees your IP.** Besides the CRISP server (see FEES.md), the Aztec node provider (`aztec-mainnet.drpc.org` by default) sees the IP
  address of every registration and cast it relays, and each of those is public on Aztec (the registered slot, the slot an input writes),
  so it can tell an input for the sender's own slot from a mask exactly as the server can. The ZKPassport servers (`bridge.zkpassport.id`,
  its dashboard API), the Ethereum endpoint and the IPFS gateway (which poll is read) also see it.
- The Sepolia CRISP deployment uses a mock compute verifier; data availability is Avail Turing, bridged by VectorX.

## Current Sepolia deployment

Interfold `0.20.0` on Sepolia: Interfold [`0x5611c8aa517FE57D05229Ff94eA37E88b1b8FDDB`](https://sepolia.etherscan.io/address/0x5611c8aa517FE57D05229Ff94eA37E88b1b8FDDB),
fee token MockUSDC `0xE2e534F7Cb95777eD870CDCaCb80B1E9E2aD555B`, faucet `0x1B4340A65BB669267BF5DE37385B139987C3F09c`. Parameter set 4
(`insecure-64`), committee of three (`Minimum`). A request names the crypto config id of its parameter set and committee size
(`cryptoConfigId` in `app/src/config.ts`).

| App | `CrispSignalAztec` | `CRISPAztecProgram` | Aztec CRISP contract |
|---|---|---|---|
| https://poll-testnet.theinterfold.com | [`0x1564dA6aF49A18F0a8E394150d3f4f370F82b084`](https://sepolia.etherscan.io/address/0x1564dA6aF49A18F0a8E394150d3f4f370F82b084) | [`0x512499F3e42174771b3De2a0dE73549c854F1400`](https://sepolia.etherscan.io/address/0x512499F3e42174771b3De2a0dE73549c854F1400) | `0x2ce63b8420957081819abd11084d3e6a7be6bed0990dd22e939e4b4f0fcba05b` (Aztec testnet) |

The Aztec contract verifies ZKPassport circuits 0.23.0 (`zkpassport_version` `0x17 << 224`).
