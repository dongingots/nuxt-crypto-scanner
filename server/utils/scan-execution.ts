import { evaluate, normalizeClosed, type Evaluation, type Settings } from './indicators'
import { collectClosedCandlePages } from './candle-pagination'
import type { MarketCandidate } from './market-universe'
import { makeMissingOutcomes, type PreparedScan, type SymbolOutcome } from '../../shared/scan-contract'

export const INTERVAL_MS = 14_400_000
export const BATCH_BUDGET_MS = 255_000
const BASE_URL = 'https://api.bybit.com'

export class BybitRequestError extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); this.name = 'BybitRequestError' }
}

export async function fetchBybitPublic<T>(path: string, query: Record<string, string> = {}, deadlineMs = Date.now() + 45_000): Promise<T> {
  const url = new URL(path, BASE_URL)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  for (let attempt = 0; attempt < 3; attempt++) {
    const remaining = deadlineMs - Date.now()
    if (remaining <= 0) throw new BybitRequestError('Batch execution time budget reached.', true)
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(Math.min(8_000, remaining)) })
      if (response.status === 429 || response.status >= 500) {
        if (attempt < 2) { await new Promise(resolve => setTimeout(resolve, Math.min(500 * (attempt + 1), Math.max(0, deadlineMs - Date.now())))); continue }
        throw new BybitRequestError(`Bybit returned HTTP ${response.status}.`, true)
      }
      if (!response.ok) throw new BybitRequestError(`Bybit returned HTTP ${response.status}.`, false)
      const body = await response.json() as { retCode?: number; retMsg?: string; result?: T }
      if (body.retCode === 10006) {
        if (attempt < 2) { await new Promise(resolve => setTimeout(resolve, Math.min(500 * (attempt + 1), Math.max(0, deadlineMs - Date.now())))); continue }
        throw new BybitRequestError(`Bybit rate limit: ${body.retMsg ?? 'request limit reached'}`, true)
      }
      if (body.retCode !== 0 || body.result === undefined) throw new BybitRequestError(`Bybit API: ${body.retMsg ?? 'invalid response'}`, false)
      return body.result
    } catch (error) {
      if (error instanceof BybitRequestError) throw error
      if (attempt === 2 || Date.now() >= deadlineMs) throw new BybitRequestError(error instanceof Error ? error.message : 'Bybit request failed.', true)
      await new Promise(resolve => setTimeout(resolve, Math.min(500 * (attempt + 1), Math.max(0, deadlineMs - Date.now()))))
    }
  }
  throw new BybitRequestError('Bybit request retries exhausted.', true)
}

export async function fetchClosedCandles(symbol: string, asOfMs: number, deadlineMs: number) {
  const requestedLimit = 200
  const fetched = await collectClosedCandlePages(async end => {
    const query: Record<string, string> = { category: 'linear', symbol, interval: '240', limit: String(requestedLimit) }
    if (end !== undefined) query.end = String(end)
    const page = await fetchBybitPublic<{ list: unknown[] }>('/v5/market/kline', query, deadlineMs)
    if (Date.now() < deadlineMs) await new Promise(resolve => setTimeout(resolve, Math.min(250, deadlineMs - Date.now())))
    return page
  }, { pageLimit: requestedLimit, maxPages: 4, required: 400, intervalMs: INTERVAL_MS, now: () => asOfMs })
  if (fetched.diagnostics.failureReason) {
    console.error('[scanner] candle history incomplete', { symbol, requestedLimit, pageCount: fetched.pageCount, pageDiagnostics: fetched.pageDiagnostics, ...fetched.diagnostics })
    throw new Error(fetched.diagnostics.failureReason)
  }
  return normalizeClosed(fetched.rows, asOfMs, 400, INTERVAL_MS)
}

export async function evaluateBatch(
  scan: PreparedScan,
  symbols: string[],
  evaluator: (candidate: MarketCandidate, settings: Settings, asOfMs: number, deadlineMs: number) => Promise<Evaluation> = async (candidate, settings, asOfMs, deadlineMs) => evaluate(await fetchClosedCandles(candidate.symbol, asOfMs, deadlineMs), settings),
  budgetMs = BATCH_BUDGET_MS,
): Promise<SymbolOutcome[]> {
  const deadlineMs = Date.now() + budgetMs
  const bySymbol = new Map(scan.manifest.map(candidate => [candidate.symbol, candidate]))
  const outcomes: SymbolOutcome[] = []
  for (let index = 0; index < symbols.length; index++) {
    const symbol = symbols[index]!
    const candidate = bySymbol.get(symbol)
    if (!candidate) { outcomes.push({ symbol, status: 'FAILED', retryable: false, reason: 'Symbol is not in the prepared manifest.' }); continue }
    if (Date.now() >= deadlineMs) {
      outcomes.push(...makeMissingOutcomes(symbols.slice(index), 'Batch time budget reached before evaluation.', true))
      break
    }
    try {
      const result = await evaluator(candidate, scan.settingsSnapshot, scan.asOfMs, deadlineMs)
      outcomes.push({ symbol, status: 'EVALUATED', result: { ...candidate, ...result } })
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Unexpected symbol evaluation error.'
      if (reason === 'insufficient_closed_candles' || reason === 'missing_or_non_contiguous_candles') outcomes.push({ symbol, status: 'INSUFFICIENT_HISTORY', reason })
      else outcomes.push({ symbol, status: 'FAILED', retryable: error instanceof BybitRequestError ? error.retryable : error instanceof TypeError || (error instanceof Error && /timeout|abort|network/i.test(error.message)), reason })
    }
  }
  return outcomes
}
