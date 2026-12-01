import { describe, expect, it } from 'vitest'
import { ema, evaluate, inspectCandleRows, normalizeClosed, rsiValues, type Candle } from '../server/utils/indicators'

describe('Laravel indicator parity', () => {
  it('uses an SMA seed for EMA', () => expect(ema([1, 2, 3, 4], 3)).toBeCloseTo(3))

  it('uses Wilder RSI and neutral RSI for a flat series', () => {
    expect(rsiValues(Array.from({ length: 29 }, () => 10))?.at(-1)).toBe(50)
    expect(rsiValues(Array.from({ length: 29 }, (_, i) => i + 1))?.at(-1)).toBe(100)
  })

  it('excludes the currently forming candle and returns oldest first', () => {
    const interval = 14_400_000, now = interval * 402
    // Bybit timestamps each candle by its UTC start. Include the current candle
    // at 402*interval; the closed candle at 401*interval ends exactly at `now`.
    const rows = Array.from({ length: 403 }, (_, i) => [interval * (402 - i), '1', '2', '1', '1.5', '10'])
    const candles = normalizeClosed(rows, now, 400, interval)
    expect(candles).toHaveLength(400)
    expect(candles[0]!.timestamp).toBe(interval * 2)
    expect(candles[0]!.timestamp).toBeLessThan(candles.at(-1)!.timestamp)
    expect(candles.at(-1)!.timestamp).toBe(now - interval)
    expect(candles.at(-1)!.timestamp + interval).toBe(now)
    expect(candles.some(candle => candle.timestamp === now)).toBe(false)
  })

  it('includes a candle at its close boundary, but not one millisecond before', () => {
    const interval = 14_400_000, candleStart = 100 * interval
    const row = [candleStart, '1', '2', '1', '1.5', '10']
    const oneMsEarly = candleStart + interval - 1
    expect(() => normalizeClosed([row], oneMsEarly, 1, interval)).toThrow('insufficient_closed_candles')
    const exactlyClosed = normalizeClosed([row], candleStart + interval, 1, interval)
    expect(exactlyClosed).toHaveLength(1)
    expect(exactlyClosed[0]!.timestamp).toBe(candleStart)
  })

  it('continues to include a candle one millisecond after close and excludes the newly forming candle', () => {
    const interval = 14_400_000, candleStart = 100 * interval
    const closed = [candleStart, '1', '2', '1', '1.5', '10']
    const forming = [candleStart + interval, '1', '2', '1', '1.5', '10']
    const candles = normalizeClosed([forming, closed], candleStart + interval + 1, 1, interval)
    expect(candles).toHaveLength(1)
    expect(candles[0]!.timestamp).toBe(candleStart)
  })

  it('requires the RSI maximum and RSI above its own 14-value SMA', () => {
    const candles: Candle[] = Array.from({ length: 400 }, (_, i) => ({ timestamp: i, open: 10 + i, high: 11 + i, low: 9 + i, close: 10 + i, volume: 100 }))
    candles[candles.length - 1] = { ...candles.at(-1)!, open: 408, high: 411, low: 407, close: 410, volume: 200 }
    const out = evaluate(candles, { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 65 })
    expect(out.rsi14).toBe(100)
    expect(out.qualified).toBe(false)
    expect(out.reasons).toContain('rsi_above_maximum')
  })

  it('qualifies only when RSI is at the maximum and above its RSI SMA', () => {
    const candles: Candle[] = Array.from({ length: 400 }, (_, i) => ({ timestamp: i, open: 100, high: 101, low: 99, close: 100 + Math.sin(i / 4), volume: i === 399 ? 200 : 100 }))
    // Set deterministic smooth gains/losses, then independently compare the mandatory predicate.
    const output = evaluate(candles, { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 65 })
    expect(output.rsi14).not.toBeNull()
    expect(output.rsiSma14).not.toBeNull()
    expect(output.qualified).toBe((output.rsi14! <= 65) && (output.rsi14! > output.rsiSma14!))
  })

  it('does not qualify invalid or insufficient close history', () => {
    const settings = { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 65 }
    const short: Candle[] = Array.from({ length: 20 }, (_, i) => ({ timestamp: i, open: 1, high: 2, low: 1, close: 1 + i / 10, volume: 100 }))
    expect(evaluate(short, settings).qualified).toBe(false)
    const invalid = [...short, { timestamp: 20, open: 0, high: 2, low: 1, close: 1, volume: 200 }]
    expect(evaluate(invalid, settings).qualified).toBe(false)
  })

  it('rejects missing, invalid, and non-contiguous candle data', () => {
    expect(() => normalizeClosed(null)).toThrow()
    const now = 500 * 14_400_000
    const rows = Array.from({ length: 400 }, (_, i) => [14_400_000 * (399 - i), '1', '2', '1', '1.5', '10'])
    rows[10]![4] = 'not-a-close'
    expect(() => normalizeClosed(rows, now, 400)).toThrow('insufficient_closed_candles')
  })

  it('reproduces a Bybit response capped at 200 candles and reports its diagnostic counts', () => {
    const interval = 14_400_000, now = 500 * interval
    const rows = Array.from({ length: 200 }, (_, i) => [interval * (499 - i), '1', '2', '1', '1.5', '10'])
    const inspected = inspectCandleRows(rows, now, 400, interval)
    expect(inspected.diagnostics.returnedCount).toBe(200)
    expect(inspected.diagnostics.closedCount).toBe(200)
    expect(inspected.diagnostics.requiredCount).toBe(400)
    expect(inspected.diagnostics.failureReason).toBe('insufficient_closed_candles')
    expect(() => normalizeClosed(rows, now, 400, interval)).toThrow('insufficient_closed_candles')
  })

  it('accepts at least 400 sufficient closed Bybit candles while excluding an unfinished row', () => {
    const interval = 14_400_000, now = 500 * interval
    const rows = Array.from({ length: 401 }, (_, i) => [interval * (500 - i), '1', '2', '1', '1.5', '10'])
    const inspected = inspectCandleRows(rows, now, 400, interval)
    expect(inspected.diagnostics.returnedCount).toBe(401)
    expect(inspected.diagnostics.closedCount).toBe(400)
    expect(inspected.diagnostics.failureReason).toBeNull()
    expect(inspected.candles).toHaveLength(400)
    expect(inspected.candles.at(-1)!.timestamp + interval).toBe(now)
  })

  it('keeps incomplete market history ineligible instead of fabricating candles', () => {
    const interval = 14_400_000, now = 500 * interval
    const rows = Array.from({ length: 399 }, (_, i) => [interval * (499 - i), '1', '2', '1', '1.5', '10'])
    const inspected = inspectCandleRows(rows, now, 400, interval)
    expect(inspected.candles).toHaveLength(399)
    expect(inspected.diagnostics.failureReason).toBe('insufficient_closed_candles')
  })
})
