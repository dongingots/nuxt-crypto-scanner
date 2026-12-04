export interface Candle { timestamp: number; open: number; high: number; low: number; close: number; volume: number }
export interface Settings { minimumTurnover: number; maximumCoinPrice: number; emaFilterEnabled: boolean; rsiMaximum: number; minimumHeikinAshiIncrease: number; requirePreviousHeikinAshiRedOrDoji: boolean }
export interface Evaluation {
  ema100: number | null; ema200: number | null; haOpen: number | null; haClose: number | null
  haIncreasePercent: number | null
  previousHaOpen: number | null; previousHaClose: number | null; previousHaColor: 'red' | 'doji' | 'green' | null
  volume: number | null; volumeSma: number | null; rsi14: number | null; rsiSma14: number | null
  qualified: boolean; reasons: string[]
}
export interface CandleDiagnostics {
  returnedCount: number
  validCount: number
  closedCount: number
  earliestTimestamp: number | null
  latestTimestamp: number | null
  nowMs: number
  requiredCount: number
  failureReason: string | null
}

export function ema(values: number[], period: number): number | null {
  if (values.length < period || period < 1) return null
  let result = values.slice(0, period).reduce((a, b) => a + b, 0) / period
  const alpha = 2 / (period + 1)
  for (const value of values.slice(period)) result = value * alpha + result * (1 - alpha)
  return result
}

export function heikinAshi(candles: Candle[]) {
  if (!candles.length) return [] as { open: number; close: number }[]
  let previousOpen = (candles[0]!.open + candles[0]!.close) / 2
  let previousClose = (candles[0]!.open + candles[0]!.high + candles[0]!.low + candles[0]!.close) / 4
  return candles.map((candle, index) => {
    const close = (candle.open + candle.high + candle.low + candle.close) / 4
    const open = index === 0 ? previousOpen : (previousOpen + previousClose) / 2
    previousOpen = open; previousClose = close
    return { open, close }
  })
}

export function rsiValues(closes: number[], period = 14): number[] | null {
  if (closes.some(value => !Number.isFinite(value) || value <= 0) || closes.length < period + 1) return null
  let gain = 0, loss = 0
  for (let i = 1; i <= period; i++) { const change = closes[i]! - closes[i - 1]!; gain += Math.max(change, 0); loss += Math.max(-change, 0) }
  gain /= period; loss /= period
  const value = () => gain === 0 && loss === 0 ? 50 : loss === 0 ? 100 : gain === 0 ? 0 : 100 - 100 / (1 + gain / loss)
  const values = [value()]
  for (let i = period + 1; i < closes.length; i++) { const change = closes[i]! - closes[i - 1]!; gain = (gain * (period - 1) + Math.max(change, 0)) / period; loss = (loss * (period - 1) + Math.max(-change, 0)) / period; values.push(value()) }
  return values
}

export function inspectCandleRows(rows: unknown, nowMs = Date.now(), required = 400, intervalMs = 14_400_000): { candles: Candle[]; diagnostics: CandleDiagnostics } {
  if (!Array.isArray(rows)) return { candles: [], diagnostics: { returnedCount: 0, validCount: 0, closedCount: 0, earliestTimestamp: null, latestTimestamp: null, nowMs, requiredCount: required, failureReason: 'candle_list_missing' } }
  const byTime = new Map<number, Candle>()
  let validCount = 0, closedCount = 0
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue
    const [rawTime, ...rawValues] = row
    const timestamp = Number(rawTime), [open, high, low, close, volume] = rawValues.slice(0, 5).map(Number)
    if (!Number.isSafeInteger(timestamp) || timestamp < 1) continue
    if (![open, high, low, close, volume].every(Number.isFinite) || [open, high, low, close].some(v => v! <= 0) || volume! < 0) continue
    if (high! < Math.max(open!, close!, low!) || low! > Math.min(open!, close!, high!)) continue
    validCount++
    if (timestamp + intervalMs > nowMs) continue
    closedCount++
    byTime.set(timestamp, { timestamp, open: open!, high: high!, low: low!, close: close!, volume: volume! })
  }
  const candles = [...byTime.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-required)
  const earliestTimestamp = candles[0]?.timestamp ?? null, latestTimestamp = candles.at(-1)?.timestamp ?? null
  let failureReason: string | null = candles.length < required ? 'insufficient_closed_candles' : null
  if (!failureReason) for (let i = 1; i < candles.length; i++) if (candles[i]!.timestamp - candles[i - 1]!.timestamp !== intervalMs) { failureReason = 'missing_or_non_contiguous_candles'; break }
  return { candles, diagnostics: { returnedCount: rows.length, validCount, closedCount, earliestTimestamp, latestTimestamp, nowMs, requiredCount: required, failureReason } }
}

export function normalizeClosed(rows: unknown, nowMs = Date.now(), required = 400, intervalMs = 14_400_000): Candle[] {
  const inspected = inspectCandleRows(rows, nowMs, required, intervalMs)
  if (inspected.diagnostics.failureReason) throw new Error(inspected.diagnostics.failureReason)
  return inspected.candles
}

export function evaluate(candles: Candle[], settings: Settings): Evaluation {
  const closes = candles.map(c => c.close), volumes = candles.map(c => c.volume), recentVolumes = volumes.slice(-20)
  const emasEnabled = settings.emaFilterEnabled
  const ema100 = emasEnabled ? ema(closes, 100) : null, ema200 = emasEnabled ? ema(closes, 200) : null
  const haValues = heikinAshi(candles), ha = haValues.at(-1), previousHa = haValues.at(-2)
  const previousHaColor = !previousHa ? null : previousHa.close < previousHa.open ? 'red' : previousHa.close === previousHa.open ? 'doji' : 'green'
  const volumeSma = recentVolumes.length === 20 ? recentVolumes.reduce((a, b) => a + b, 0) / 20 : null
  const haIncreasePercent = ha && Number.isFinite(ha.open) && ha.open > 0 && Number.isFinite(ha.close)
    ? ((ha.close - ha.open) / ha.open) * 100
    : null
  const rsi = rsiValues(closes), rsi14 = rsi?.at(-1) ?? null
  const recentRsi = rsi?.slice(-14) ?? [], rsiSma14 = recentRsi.length === 14 ? recentRsi.reduce((a, b) => a + b, 0) / 14 : null
  const reasons: string[] = []
  if (emasEnabled && !(ema100 !== null && ema200 !== null && ema100 > ema200)) reasons.push('ema_100_not_above_ema_200')
  if (!(ha && ha.close > ha.open)) reasons.push('latest_heikin_ashi_not_green')
  if (settings.requirePreviousHeikinAshiRedOrDoji && !(previousHa && previousHa.close <= previousHa.open)) reasons.push('previous_heikin_ashi_not_red_or_doji')
  if (!(haIncreasePercent !== null && haIncreasePercent >= settings.minimumHeikinAshiIncrease)) reasons.push('heikin_ashi_increase_below_minimum')
  if (!(volumeSma !== null && candles.at(-1)!.volume > volumeSma)) reasons.push('volume_not_above_sma')
  if (rsi14 === null) reasons.push('insufficient_rsi_history')
  else if (rsi14 > settings.rsiMaximum) reasons.push('rsi_above_maximum')
  if (rsiSma14 === null) reasons.push('insufficient_rsi_sma_history')
  else if (rsi14 !== null && rsi14 <= rsiSma14) reasons.push('rsi_not_above_sma')
  return { ema100, ema200, haOpen: ha?.open ?? null, haClose: ha?.close ?? null, haIncreasePercent, previousHaOpen: previousHa?.open ?? null, previousHaClose: previousHa?.close ?? null, previousHaColor, volume: candles.at(-1)?.volume ?? null, volumeSma, rsi14, rsiSma14, qualified: reasons.length === 0, reasons }
}
