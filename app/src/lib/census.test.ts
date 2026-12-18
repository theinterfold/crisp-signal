import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registeredIn } from './census'

const A = '0x00000000000000000000000000000000000000aa'
const B = '0x00000000000000000000000000000000000000bb'

describe('registeredIn', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('compares addresses regardless of case', async () => {
    expect(await registeredIn(async () => [A.toUpperCase().replace('0X', '0x') as typeof A], [A, B])).toEqual([true, false])
  })

  it('gives up on a census read that hangs, so a restore is not stalled', async () => {
    const answer = registeredIn(() => new Promise(() => {}), [A], 10_000)
    await vi.advanceTimersByTimeAsync(9_999)
    let settled = false
    void answer.then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await answer).toBeUndefined()
  })

  it('treats a failed read as could not be checked', async () => {
    expect(await registeredIn(async () => Promise.reject(new Error('node down')), [A])).toBeUndefined()
  })
})
