import { describe, expect, it } from 'vitest'
import { assertPinnedAztecContract, assertPinnedProgram } from './deployment'

const pins = {
  program: '0x3ca77E5dAAE6326b40fd5eF1Af32a83383D1fadf' as const,
  aztecContract: `0x${'ab'.repeat(32)}` as const,
}

describe('the pinned deployment', () => {
  it('accepts the program and Aztec contract the build is made for, whatever the case', () => {
    assertPinnedProgram('0x3ca77e5daae6326b40fd5ef1af32a83383d1fadf', pins)
    assertPinnedAztecContract(`0x${'AB'.repeat(32)}`, pins)
  })

  it('refuses a program or an Aztec contract an endpoint named instead', () => {
    expect(() => assertPinnedProgram('0x7777777777777777777777777777777777777777', pins)).toThrow(/built for 0x3ca77E5d/)
    expect(() => assertPinnedAztecContract(`0x${'66'.repeat(32)}`, pins)).toThrow(/Aztec contract 0x6666.*built for 0xabab/)
  })

  it('pins nothing on testnet', () => {
    assertPinnedProgram('0x7777777777777777777777777777777777777777', undefined)
    assertPinnedAztecContract(`0x${'66'.repeat(32)}`, undefined)
  })
})
