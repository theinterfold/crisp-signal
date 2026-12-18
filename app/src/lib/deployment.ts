import { getAddress, hexToBigInt, type Address, type Hex } from 'viem'

/** What a mainnet build was made for (`PINNED_DEPLOYMENT` of `config.ts`); `undefined` on testnet, which pins nothing. */
export type Pins = { program: Address; aztecContract: Hex } | undefined

/**
 * Refuses an L1 program that is not the one the build is pinned to. The board, the Interfold and the program are read from Ethereum, and
 * what Ethereum says is only as good as the endpoint that said it: a pin names the contract no answer can change.
 */
export function assertPinnedProgram(program: Address, pins: Pins): void {
  if (pins && getAddress(program) !== getAddress(pins.program)) {
    throw new Error(`Ethereum names the CRISP program ${program}, but this app is built for ${pins.program}. Do not use this poll.`)
  }
}

/** Refuses an Aztec contract that is not the pinned one (its address commits to its class and constructor arguments). */
export function assertPinnedAztecContract(aztecContract: Hex, pins: Pins): void {
  if (pins && hexToBigInt(aztecContract) !== hexToBigInt(pins.aztecContract)) {
    throw new Error(`The CRISP program on Ethereum is wired to the Aztec contract ${aztecContract}, but this app is built for ${pins.aztecContract}. Do not use this poll.`)
  }
}
