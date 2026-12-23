// Reads every Session node, its operator and its stakers at one Arbitrum block, for the voter-list polls.
//
//   node scripts/session-nodes.mjs snapshot [block]   writes app/src/data/sessionNodes.json (default: a recent block)
//   node scripts/session-nodes.mjs check              reads the snapshot's block again and compares
//
// The app builds voter lists from that file and checks them against it.
// Nodes that asked to leave but are still registered count. `check` needs an endpoint that keeps old state, as the default does; set
// ARBITRUM_RPC_URL for another.
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../../app/package.json', import.meta.url))
const { createPublicClient, http, parseAbi } = require('viem')
const { arbitrum } = require('viem/chains')

const REWARDS = '0xC2B9fC251aC068763EbDfdecc792E3352E351c00'
const abi = parseAbi([
  'struct BN256G1 { uint256 X; uint256 Y; }',
  'struct Staker { address addr; address beneficiary; }',
  'struct Contributor { Staker staker; uint256 stakedAmount; }',
  'struct ServiceNode { uint64 next; uint64 prev; address operator; BN256G1 blsPubkey; uint256 addedTimestamp; uint256 leaveRequestTimestamp; uint256 latestLeaveRequestTimestamp; uint256 deposit; Contributor[] contributors; uint256 ed25519Pubkey; }',
  'function allServiceNodeIDs() view returns (uint64[] ids, BN256G1[] pubkeys)',
  'function serviceNodes(uint64) view returns (ServiceNode)',
  'function totalNodes() view returns (uint256)',
])

const client = createPublicClient({
  chain: arbitrum,
  transport: http(process.env.ARBITRUM_RPC_URL || 'https://arb-one.api.pocket.network'),
  batch: { multicall: true },
})

const SNAPSHOT = new URL('../../app/src/data/sessionNodes.json', import.meta.url)

async function nodesAt(blockNumber) {
  const at = { address: REWARDS, abi, blockNumber }
  const [[ids], total, block] = await Promise.all([
    client.readContract({ ...at, functionName: 'allServiceNodeIDs' }),
    client.readContract({ ...at, functionName: 'totalNodes' }),
    client.getBlock({ blockNumber }),
  ])
  if (BigInt(ids.length) !== total) throw new Error(`the contract lists ${ids.length} nodes but counts ${total}`)
  const nodes = []
  for (let i = 0; i < ids.length; i += 100) {
    nodes.push(...(await Promise.all(ids.slice(i, i + 100).map((id) => client.readContract({ ...at, functionName: 'serviceNodes', args: [id] })))))
  }
  const zero = nodes.findIndex((node) => BigInt(node.operator) === 0n)
  if (zero !== -1) throw new Error(`node ${ids[zero]} has no operator`)
  const blockTime = new Date(Number(block.timestamp) * 1000).toISOString()
  const ascending = (addresses) => [...new Set(addresses)].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
  const addresses = ascending(nodes.flatMap((node) => [node.operator, ...node.contributors.map((c) => c.staker.addr)]))
  const index = new Map(addresses.map((address, i) => [address, i]))
  return {
    contract: REWARDS,
    block: Number(blockNumber),
    blockTime,
    addresses,
    // [id, ed25519 key, operator, [[staker, stake in SESH's smallest unit], …]], people as positions in `addresses`.
    nodes: nodes.map((node, i) => [
      Number(ids[i]),
      node.ed25519Pubkey.toString(16).padStart(64, '0'),
      index.get(node.operator),
      node.contributors.map((c) => [index.get(c.staker.addr), Number(c.stakedAmount)]),
    ]),
  }
}

const [command, argument] = process.argv.slice(2)
if (command === 'snapshot') {
  const snapshot = await nodesAt(argument ? BigInt(argument) : (await client.getBlockNumber()) - 100n)
  writeFileSync(SNAPSHOT, `${JSON.stringify(snapshot)}\n`)
  const operators = new Set(snapshot.nodes.map(([, , operator]) => operator)).size
  console.log(`block ${snapshot.block} (${snapshot.blockTime}): ${snapshot.nodes.length} nodes, ${operators} operators, ${snapshot.addresses.length} operators and stakers`)
} else if (command === 'check') {
  const claimed = JSON.parse(readFileSync(SNAPSHOT, 'utf8'))
  if (JSON.stringify(await nodesAt(BigInt(claimed.block))) !== JSON.stringify(claimed)) throw new Error(`the snapshot is not what Arbitrum holds at block ${claimed.block}`)
  console.log(`the snapshot matches Arbitrum at block ${claimed.block}`)
} else {
  console.error('usage: session-nodes.mjs snapshot [block] | check')
  process.exit(1)
}
