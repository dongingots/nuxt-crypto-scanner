import { describe, expect, it } from 'vitest'
import { collectClosedCandlePages } from '../server/utils/candle-pagination'

const interval = 14_400_000
const candle = (start: number) => [start, '1', '2', '1', '1.5', '10']

describe('Bybit candle pagination', () => {
  it('continues after a short nonempty page when older history may exist', async () => {
    const now = 1000 * interval
    const firstPage = Array.from({ length: 200 }, (_, i) => candle((999 - i) * interval))
    const secondPage = Array.from({ length: 164 }, (_, i) => candle((799 - i) * interval))
    const thirdPage = Array.from({ length: 40 }, (_, i) => candle((635 - i) * interval))
    const ends: (number | undefined)[] = []
    const result = await collectClosedCandlePages(async end => {
      ends.push(end)
      return { list: [firstPage, secondPage, thirdPage][ends.length - 1]! }
    }, { now: () => now })

    expect(ends).toEqual([undefined, 800 * interval - 1, 636 * interval - 1])
    expect(result.pageCount).toBe(3)
    expect(result.rows).toHaveLength(404)
    expect(result.diagnostics.failureReason).toBeNull()
  })

  it('stops at an empty page and classifies truly short history as insufficient', async () => {
    const now = 500 * interval
    const calls: (number | undefined)[] = []
    const result = await collectClosedCandlePages(async end => {
      calls.push(end)
      return { list: calls.length === 1 ? Array.from({ length: 200 }, (_, i) => candle((499 - i) * interval)) : [] }
    }, { now: () => now })
    expect(result.pageCount).toBe(2)
    expect(result.diagnostics.closedCount).toBe(200)
    expect(result.diagnostics.failureReason).toBe('insufficient_closed_candles')
  })
})
