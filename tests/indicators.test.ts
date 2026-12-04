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
    const out = evaluate(candles, { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 65, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true })
    expect(out.rsi14).toBe(100)
    expect(out.qualified).toBe(false)
    expect(out.reasons).toContain('rsi_above_maximum')
  })

  it('qualifies only when RSI is at the maximum and above its RSI SMA', () => {
    const candles: Candle[] = Array.from({ length: 400 }, (_, i) => ({ timestamp: i, open: 100, high: 101, low: 99, close: 100 + Math.sin(i / 4), volume: i === 399 ? 200 : 100 }))
    // Set deterministic smooth gains/losses, then independently compare the mandatory predicate.
    const output = evaluate(candles, { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 65, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: false })
    expect(output.rsi14).not.toBeNull()
    expect(output.rsiSma14).not.toBeNull()
    expect(output.qualified).toBe((output.rsi14! <= 65) && (output.rsi14! > output.rsiSma14!))
  })

  it('requires a green latest closed HA candle with at least a 5% open-to-close increase', () => {
    const settings = { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 100, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true }
    const interval = 14_400_000
    const makeCandles = (increase: number, lastOpen = 100, forming = false): Candle[] => {
      const candles: Candle[] = Array.from({ length: 400 }, (_, i) => ({
        timestamp: i * interval, open: 100, high: 100.1, low: 99.9, close: 100, volume: 100,
      }))
      // Keep the prior HA open at 100 while setting the preceding HA close to 100.
      // A symmetric high/low preserves the requested HA close exactly.
      const haClose = lastOpen * (1 + increase / 100)
      candles[399] = { ...candles[399]!, open: haClose, high: haClose, low: haClose, close: haClose, volume: 200 }
      if (forming) candles.push({ timestamp: 400 * interval, open: 100, high: 100, low: 100, close: 100, volume: 100 })
      return candles
    }
    for (const [increase, expected] of [[5, true], [5.01, true], [4.99, false]] as const) {
      const result = evaluate(makeCandles(increase), settings)
      expect(result.haIncreasePercent).toBeCloseTo(increase, 8)
      expect(result.reasons.includes('heikin_ashi_increase_below_minimum')).toBe(!expected)
    }
    expect(evaluate(makeCandles(5), settings).haIncreasePercent).toBe(5)
    expect(evaluate(makeCandles(5, 100, true), settings).haIncreasePercent).toBe(-2.4390243902439024)
    expect(evaluate(makeCandles(7.26), { ...settings, minimumHeikinAshiIncrease: 7.25 }).reasons).not.toContain('heikin_ashi_increase_below_minimum')
    expect(evaluate(makeCandles(7.24), { ...settings, minimumHeikinAshiIncrease: 7.25 }).reasons).toContain('heikin_ashi_increase_below_minimum')
  })

  it('requires a previous red or doji HA candle before the latest green HA candle', () => {
    const settings = { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 100, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true }
    const makeCandles = (previousPrice: number, latestPrice: number): Candle[] => {
      const candles: Candle[] = Array.from({ length: 400 }, (_, i) => ({ timestamp: i, open: 100, high: 100, low: 100, close: 100, volume: i === 399 ? 200 : 100 }))
      candles[398] = { ...candles[398]!, open: previousPrice, high: previousPrice, low: previousPrice, close: previousPrice }
      candles[399] = { ...candles[399]!, open: latestPrice, high: latestPrice, low: latestPrice, close: latestPrice, volume: 200 }
      return candles
    }
    const previousRedLatestGreen = evaluate(makeCandles(90, 100), settings)
    expect(previousRedLatestGreen.previousHaColor).toBe('red')
    expect(previousRedLatestGreen.reasons).not.toContain('previous_heikin_ashi_not_red_or_doji')
    expect(previousRedLatestGreen.reasons).not.toContain('latest_heikin_ashi_not_green')

    const previousDojiLatestGreen = evaluate(makeCandles(100, 105), settings)
    expect(previousDojiLatestGreen.previousHaColor).toBe('doji')
    expect(previousDojiLatestGreen.reasons).not.toContain('previous_heikin_ashi_not_red_or_doji')
    expect(previousDojiLatestGreen.reasons).not.toContain('latest_heikin_ashi_not_green')

    const previousGreenLatestGreen = evaluate(makeCandles(105, 110), settings)
    expect(previousGreenLatestGreen.previousHaColor).toBe('green')
    expect(previousGreenLatestGreen.reasons).toContain('previous_heikin_ashi_not_red_or_doji')
    expect(previousGreenLatestGreen.reasons).not.toContain('latest_heikin_ashi_not_green')

    expect(evaluate(makeCandles(90, 90), settings).reasons).toContain('latest_heikin_ashi_not_green')
    expect(evaluate(makeCandles(100, 100), settings).reasons).toContain('latest_heikin_ashi_not_green')
    expect(evaluate(makeCandles(105, 100), settings).reasons).toContain('latest_heikin_ashi_not_green')

    const toggleOff = evaluate(makeCandles(105, 110), { ...settings, requirePreviousHeikinAshiRedOrDoji: false })
    expect(toggleOff.reasons).not.toContain('previous_heikin_ashi_not_red_or_doji')
    expect(toggleOff.reasons).not.toContain('latest_heikin_ashi_not_green')
  })

  it('uses the final two fully closed candle indexes for previous and latest HA colors', () => {
    const interval = 14_400_000, now = 401 * interval
    const rows = Array.from({ length: 402 }, (_, i) => [i * interval, '100', '100', '100', '100', '100'])
    rows[399] = [399 * interval, '90', '90', '90', '90', '100']
    rows[400] = [400 * interval, '100', '100', '100', '100', '200']
    // This forming candle would change the pattern if it were included.
    rows[401] = [401 * interval, '1000', '1000', '1000', '1000', '100']
    const candles = normalizeClosed(rows, now, 400, interval)
    const result = evaluate(candles, { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 100, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true })
    expect(candles.at(-2)!.timestamp).toBe(399 * interval)
    expect(candles.at(-1)!.timestamp).toBe(400 * interval)
    expect(result.previousHaColor).toBe('red')
    expect(result.previousHaOpen).toBe(100)
    expect(result.previousHaClose).toBe(90)
    expect(result.haOpen).toBe(95)
    expect(result.haClose).toBe(100)
  })

  it('requires a green HA candle and safely rejects zero or invalid HA opens', () => {
    const settings = { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 100, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true }
    const candles: Candle[] = Array.from({ length: 400 }, (_, i) => ({ timestamp: i, open: 100, high: 100, low: 100, close: 100, volume: 100 }))
    // This final candle creates a red HA body despite an absolute-looking move.
    candles[399] = { ...candles[399]!, open: 90, high: 110, low: 90, close: 90, volume: 200 }
    const red = evaluate(candles, settings)
    expect(red.haClose).toBeLessThan(red.haOpen!)
    expect(red.reasons).toContain('latest_heikin_ashi_not_green')
    expect(red.qualified).toBe(false)

    const zeroOpen = Array.from({ length: 400 }, (_, i) => ({ timestamp: i, open: 100, high: 100, low: 100, close: 100, volume: 100 }))
    zeroOpen[399] = { ...zeroOpen[399]!, open: -100, high: -100, low: -100, close: -100 }
    const invalid = evaluate(zeroOpen, settings)
    expect(invalid.haIncreasePercent).toBe(-200)
    expect(invalid.haOpen).toBe(100)
    expect(invalid.reasons).toContain('heikin_ashi_increase_below_minimum')
    expect(invalid.qualified).toBe(false)
  })

  it('preserves EMA, volume, RSI, green HA, and 400 candle requirements', () => {
    const settings = { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: true, rsiMaximum: 65, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true }
    const flat: Candle[] = Array.from({ length: 400 }, (_, i) => ({ timestamp: i, open: 100, high: 100, low: 100, close: 100, volume: 100 }))
    const result = evaluate(flat, settings)
    expect(result.reasons).toContain('ema_100_not_above_ema_200')
    expect(result.reasons).toContain('volume_not_above_sma')
    expect(result.rsi14).toBe(50)
    expect(result.reasons).toContain('rsi_not_above_sma')
    const short = flat.slice(0, 14)
    expect(evaluate(short, settings).reasons).toContain('insufficient_rsi_history')
    expect(evaluate(short, settings).qualified).toBe(false)
  })

  it('does not qualify invalid or insufficient close history', () => {
    const settings = { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 65, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true }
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
