# Aztec fees

Every voter transaction (register, cast, mask) needs an Aztec fee payer, because voters hold no Fee Juice.

| Network | Fee payer | Configuration |
| --- | --- | --- |
| Testnet (poll-testnet.theinterfold.com) | Aztec's SponsoredFPC, which pays for everything; or, when `VITE_FEE_FPC_ADDRESS` is set, a `CrispFpc` with server tickets exactly as on mainnet | `VITE_FEE_FPC_ADDRESS`, **optional** (a 32-byte Aztec address; a malformed value is an error) |
| Mainnet (poll.theinterfold.com) | `CrispFpc`, our own fee payer (crisp repo, `extensions/aztec/contracts/crisp_fpc`) | `VITE_MAINNET_FEE_FPC_ADDRESS`, **required**: a mainnet build without it fails (`networkEnv.ts`) |

A mainnet build has no SponsoredFPC fallback (the network has none) and reads only `VITE_MAINNET_FEE_FPC_ADDRESS`. A testnet build reads only
`VITE_FEE_FPC_ADDRESS`: set, it behaves like mainnet (tickets from the CRISP server, which then needs its `FEE_*` variables); unset, SponsoredFPC.
`NETWORK.feeFpc` in `app/src/config.ts` carries it (`undefined` on the testnet without one);
`app/src/lib/fee.ts` builds the payments from it.

## Tickets come from the CRISP server

`CrispFpc` pays for a transaction that carries a **ticket**: a single-use voucher, signed by the operator key, bound to the sending
account and the network, valid until a 10-minute boundary, and signed over the **gas limits** (`maxL2Gas`, `maxDaGas`) the transaction must declare;
`CrispFpc.sponsor(ticket_id, expires_at, max_l2_gas, max_da_gas, signature)` checks them. The poll site does **not** sign tickets any more (the former
`/api/fee-ticket` Vercel function and its key are gone). The browser asks the CRISP server it already uses
(`POST {server}/voting/remote-input/fee-ticket`):

| Transaction | Request body | What the server checks |
| --- | --- | --- |
| register | `{ kind: "register", e3Id, account, proof }`: the ZKPassport proof capsule the registration carries (32-byte words, hex) | the proof, for this round's scope and rules (real documents only on mainnet); a few tickets per (round, document identifier) |
| cast, mask | `{ kind: "cast", e3Id, account, tag }`: the tag of the staging pass the server accepted for this ballot | the pass was accepted in staging for that round; a few tickets per pass |

Answers: `200 { ticketId, expiresAt, maxL2Gas, maxDaGas, signature }` (decimal strings); `403` credential refused; `429` a per-credential limit or the round/day Fee Juice
budget; `503` the server has no fee configuration or is not ready (its reason is shown). The app shows the server's reason (`FeeRefusedError`). `GET .../fee-ticket/config`
tells which FPC, L1 chain and rollup version the server sponsors for. The server keeps the budgets and never logs the account, the IP
or the ticket id.

## One ticket per transaction, from a fresh account

- **One ticket per transaction.** `feeForTransaction` asks once, before the transaction is built, and the payment method it returns serves
  the simulation and the send alike. A simulation spends nothing.
- **A fresh throwaway account per sponsored transaction** (`createTransactionAccount` in `aztec.ts`): random keys, initializerless
  (nothing deployed, nothing paid), never stored. A cast is authorized by the slot key and a registration binds its sender only inside
  that transaction, so nothing ties the account to the voter or to another transaction. For `register` the account is made *before* the
  ZKPassport proof is requested (the proof is bound to its address) and sends that registration. The ticket is asked for that
  account only. The browser keeps **no** Aztec account any more (the old `crisp-signal:aztec-account:v1` entry is erased on load); the
  page's session account is a throwaway used only for reads.
- Nothing stores or logs an account next to a slot.

## What the server keeps per credential

For each credential (a pass tag, a document identifier) the server keeps how many tickets it has issued, when the last expires and **the
siloed nullifier that last ticket spends** (a hash of the ticket id, enough to ask the chain whether it was used; not the id). Two things
follow. First, a credential gets one ticket at a time: while the last ticket is unexpired and unspent the server answers `429 still valid`
instead of issuing another, which is why a retry must reuse the ticket it holds (below). Second, the operator can see, for a pass or a
document, whether and when its ticket was spent; the staging request already tells it the slot and the registration proof the document, so
no new pair is learned, but it is one more record to protect. A new ticket comes only after the old one expired or was spent.

## Retries reuse the ticket

The ticket is kept with the transaction's account (and, for a registration, its proof) while it has more than a minute to live. A failed
registration shows "Retry the registration (same proof)", which sends the same transaction from the same account with the same ticket and
asks the server for nothing. A ticket is asked for anew only when it expired, or when the chain refused the transaction because the ticket
was already spent (the held ticket is then dropped). Scanning again makes a new account and a new proof, and the server refuses a second
ticket for the same document while the first is still valid.

## Gas

The ticket fixes the gas limits. The app therefore asks for the ticket **before** it builds or simulates the transaction (a registration:
once its proof capsule is built; a cast: once its staging pass is accepted), declares the ticket's `maxL2Gas` / `maxDaGas` as the gas
limits, teardown 0, and the fee bids from the FPC's policy (`get_policy`, simulated for every transaction, so the app follows the admin's changes; the policy's fee caps, priority fee
0). It refuses a ticket above the policy's gas caps. The same ticket pays the simulation and the send. The operator sizes the limits to the
worst real `register*` / `cast` (crisp repo, `extensions/aztec/README.md`).

## Privacy: a trust assumption

Getting a ticket means two kinds of request reach the CRISP server: the registration (with the ZKPassport proof) and, for each ballot or
mask, the staging pass. The server operator, or anyone who controls its reverse proxy, could join the **IP addresses** of those requests
and so tell a ballot sent for the voter's own slot from a mask. The server uses IPs only for in-memory rate limiting and never persists or
logs them (nor the account or the ticket id), but that is a promise of the operator, not something the app can check. Per transaction the
account is fresh and the ticket names only it, so tickets link nothing by themselves. Mitigation, not built yet: an OHTTP relay between
the app and the server. The same text is in the About page's limits (`app/src/pages/About.tsx`).

The **Aztec node provider** (`aztec-mainnet.drpc.org` by default; `VITE_MAINNET_AZTEC_NODE_URL`) has the same linkage: every registration and
cast goes through it, from the voter's IP, and the registered slot and the slot an input writes are public on Aztec, so the provider can
also tell an input for the sender's own slot from a mask. The Ethereum endpoint, the IPFS gateway and the ZKPassport relay see the voter's
IP too, for the reads and the passport request they serve.

## Operating

Keys, the Fee Juice float, top-up cadence and alerts are the CRISP server's and the FPC's runbook (crisp repo,
`extensions/aztec/README.md`), not this app's. A mainnet build needs, besides the other `VITE_MAINNET_*` values, the address of the
`CrispFpc` on Aztec mainnet and a `VITE_MAINNET_CRISP_SERVER_URL` whose server has the `FEE_*` variables set.
