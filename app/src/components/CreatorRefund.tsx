import { BaseError, ContractFunctionRevertedError, type Address, type Hex } from 'viem'
import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useAccount, useWriteContract } from 'wagmi'
import { BOARD_ADDRESS, CHAIN, INTERFOLD_ADDRESS } from '../config'
import { crispSignalAztecAbi, interfoldAbi } from '../lib/abi'
import { publicClient } from '../lib/chain'
import { errorMessage } from '../lib/format'
import { membersClient } from '../lib/members'
import type { Poll } from '../lib/polls'
import WalletProvider from '../lib/wallet'
import { ConnectButton } from './ConnectButton'
import { ExplorerLink } from './ExplorerLink'
import { Notice } from './PollBits'

/** `board`: the voter-list board has the same `claimRefund`. `settle`: the failed round to settle first, if nobody has. */
type RefundProps = { poll: Pick<Poll, 'id' | 'creator'>; board: Address; settle?: bigint }

/**
 * Only the poll's creator (a wallet user) can claim the refund of a failed round; voters never touch the wallet. This is the only part of
 * the poll page that needs the wallet stack, so the page loads it on demand.
 */
export default function CreatorRefund({ poll }: Pick<RefundProps, 'poll'>) {
  return (
    <WalletProvider>
      <RefundClaim poll={poll} board={BOARD_ADDRESS} />
    </WalletProvider>
  )
}

/** The same on a page that already has the wallet stack: a second provider inside the first is an error. */
export function RefundClaim({ poll, board, settle }: RefundProps) {
  const { address } = useAccount()
  if (address?.toLowerCase() === poll.creator.toLowerCase()) return <Refund poll={poll} board={board} settle={settle} />
  if (address) return null
  return (
    <section className="card stack">
      <h2>Refund</h2>
      <p className="muted small">The round failed. The creator can connect their wallet to claim the fee refund.</p>
      <ConnectButton />
    </section>
  )
}

function Refund({ poll, board, settle }: RefundProps) {
  const { address } = useAccount()
  const { writeContractAsync } = useWriteContract()
  const queryClient = useQueryClient()
  const [state, setState] = useState<{ busy?: boolean; error?: string; done?: Hex }>({})

  async function claim() {
    setState({ busy: true })
    try {
      if (settle !== undefined) {
        // Interfold works out the refund only once someone asks it to, and refuses when that is already done.
        const step = { address: INTERFOLD_ADDRESS, abi: interfoldAbi, functionName: 'processE3Failure', args: [settle] } as const
        const needed = await membersClient.simulateContract({ ...step, account: address }).then(
          () => true,
          (e) => {
            const reverted = e instanceof BaseError ? e.walk((cause) => cause instanceof ContractFunctionRevertedError) : undefined
            if (reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName === 'SettlementBlocked')
              throw new Error('Interfold holds the refund of a failed round until the time to penalise its nodes has passed. Try again later.')
            return false
          },
        )
        if (needed) await membersClient.waitForTransactionReceipt({ hash: await writeContractAsync({ ...step, chainId: CHAIN.id }) })
      }
      const hash = await writeContractAsync({
        address: board,
        abi: crispSignalAztecAbi,
        functionName: 'claimRefund',
        args: [poll.id],
        chainId: CHAIN.id,
      })
      const receipt = await publicClient.waitForTransactionReceipt({ hash })
      if (receipt.status !== 'success') throw new Error('The refund transaction reverted.')
      setState({ done: hash })
      await queryClient.invalidateQueries({ queryKey: ['poll', poll.id.toString()] })
    } catch (e) {
      setState({ error: errorMessage(e) })
    }
  }

  return (
    <section className="card stack">
      <h2>Refund</h2>
      <p className="muted small">The round failed. Claim the requester's share of the fee.</p>
      {state.error && <Notice tone="error">{state.error}</Notice>}
      {state.done ? (
        <Notice tone="success">
          Refund claimed. <ExplorerLink chain="l1" kind="tx" id={state.done} />
        </Notice>
      ) : (
        <button className="btn secondary" disabled={state.busy} onClick={claim}>
          {state.busy ? 'Claiming…' : 'Claim refund'}
        </button>
      )}
    </section>
  )
}
