import type { CrispAztecList, TypedDataSigner } from '@crisp-e3/aztec'
import { hashTypedData, recoverAddress, type Address, type Hex, type TypedDataDefinition } from 'viem'
import { getSession, loadSdk } from './aztec'
import type { Voter } from './castInput'
import { ensureCircuits } from './circuits'
import { membersConfig, votesOf, type VoterList } from './members'
import { loadPilotDeployment } from './pilot'

/*
 * Voting in a voter-list poll: the slot is the voter's own wallet and nobody registers, so the server can see whose staging pass a
 * ciphertext came with. The wallet signs twice for a vote (the ballot and the request to store it) and once for a mask.
 */

let clientPromise: Promise<CrispAztecList> | undefined
function getListClient(): Promise<CrispAztecList> {
  clientPromise ??= (async () => {
    const [sdk, session, { aztecContract }] = await Promise.all([loadSdk(), getSession(), loadPilotDeployment(membersConfig().board)])
    return sdk.CrispAztecList.connect(session, aztecContract)
  })()
  clientPromise.catch(() => (clientPromise = undefined))
  return clientPromise
}

/** Loads what a ballot needs while the voter is still reading, so that the first one does not wait for it. */
export const warmUpListVoting = (paramSet: number) => Promise.all([ensureCircuits(paramSet), getListClient()])

/** The wallet signs with the key of the listed address, or the proof cannot be made: a contract wallet signs some other way. */
export const signerFor =
  <T>(wallet: Address, sign: (typedData: T) => Promise<Hex>) =>
  async (typedData: T): Promise<Hex> => {
    const signature = await sign(typedData)
    const signer = await recoverAddress({ hash: hashTypedData(typedData as TypedDataDefinition), signature }).catch(() => undefined)
    if (signer?.toLowerCase() !== wallet.toLowerCase()) {
      throw new Error('The signature is not from the listed address itself. Contract wallets, such as a Safe, cannot vote in this pilot.')
    }
    return signature
  }

/** `list`: the voter list, already checked against the board's root. */
export function listVoter(e3Id: bigint, list: VoterList, wallet: Address, sign: TypedDataSigner): Voter {
  const signer = signerFor(wallet, sign) as TypedDataSigner
  return {
    config: membersConfig(),
    serverKind: 'aztec-list',
    client: getListClient,
    async cast(session, args) {
      const [{ CrispAztecList }, client] = await Promise.all([loadSdk(), getListClient()])
      return new CrispAztecList(session, client.contract, client.interfold).cast(args)
    },
    async census() {
      const client = await getListClient()
      if ((await client.getCensusRoot(e3Id)) !== list.root) throw new Error("The voter tree of this round on Aztec is not the poll's, so ballots are not made for it.")
      return list
    },
    own: wallet,
    votes: (slot) => votesOf(list, slot),
    signBallot: signer,
    stagingSigner: { signTypedData: signer },
    counterKey: `crisp-signal:members-staging:${e3Id}:${wallet.toLowerCase()}`,
  }
}
