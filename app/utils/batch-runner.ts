import { BATCH_SIZE, type PreparedScan, type SymbolOutcome } from './scan-types'
import { inspectManifestSymbols } from '#shared/symbol-validation'

export interface BatchReply { scanId: string; manifestHash: string; asOfMs: number; outcomes: SymbolOutcome[] }
export type BatchSender = (scan: PreparedScan, symbols: string[]) => Promise<unknown>
export type BatchProgress = (batch: { index: number; total: number; symbols: string[]; attempt: number; outcomes: SymbolOutcome[] }) => void

export function scanStatus(expectedSymbols: string[], outcomes: SymbolOutcome[]): 'INCOMPLETE' | 'COMPLETE' {
  const expected = new Set(expectedSymbols), seen = new Set<string>()
  if (expected.size !== expectedSymbols.length) return 'INCOMPLETE'
  for (const outcome of outcomes) {
    if (!expected.has(outcome.symbol) || seen.has(outcome.symbol) || outcome.status === 'FAILED') return 'INCOMPLETE'
    seen.add(outcome.symbol)
  }
  return seen.size === expected.size ? 'COMPLETE' : 'INCOMPLETE'
}

function failed(symbol: string, reason: string): SymbolOutcome { return { symbol, status: 'FAILED', retryable: true, reason } }

function validateReply(raw: unknown, scan: PreparedScan, requested: string[]): SymbolOutcome[] {
  if (!raw || typeof raw !== 'object') return requested.map(symbol => failed(symbol, 'Invalid batch response.'))
  const reply = raw as Partial<BatchReply>
  if (reply.scanId !== scan.scanId || reply.manifestHash !== scan.manifestHash || reply.asOfMs !== scan.asOfMs || !Array.isArray(reply.outcomes)) {
    return requested.map(symbol => failed(symbol, 'Batch response did not match the active scan snapshot.'))
  }
  const requestedSet = new Set(requested), seen = new Set<string>()
  if (inspectManifestSymbols(reply.outcomes.map(outcome => outcome && typeof outcome === 'object' ? outcome.symbol : undefined)).length) {
    return requested.map(symbol => failed(symbol, 'Batch response contained an invalid symbol.'))
  }
  for (const outcome of reply.outcomes) {
    if (!outcome || typeof outcome !== 'object' || typeof outcome.symbol !== 'string' || !requestedSet.has(outcome.symbol) || seen.has(outcome.symbol)) {
      return requested.map(symbol => failed(symbol, 'Batch response contained a missing, duplicate, or unexpected symbol result.'))
    }
    seen.add(outcome.symbol)
  }
  return requested.map(symbol => {
    const outcome = reply.outcomes!.find(row => row.symbol === symbol)
    if (!outcome) return failed(symbol, 'Batch response omitted this requested symbol.')
    if (outcome.status === 'EVALUATED' && outcome.result && outcome.result.symbol === symbol && typeof outcome.result.qualified === 'boolean') return outcome
    if (outcome.status === 'INSUFFICIENT_HISTORY' && typeof outcome.reason === 'string' && outcome.reason.length > 0) return outcome
    if (outcome.status === 'FAILED' && typeof outcome.retryable === 'boolean' && typeof outcome.reason === 'string' && outcome.reason.length > 0) return outcome
    return failed(symbol, 'Batch response contained an invalid outcome.')
  })
}

export async function runSequentialBatches(
  scan: PreparedScan,
  symbols: string[],
  send: BatchSender,
  onProgress: BatchProgress = () => undefined,
  maximumAutomaticRetries = 1,
): Promise<SymbolOutcome[]> {
  if (!Number.isInteger(maximumAutomaticRetries) || maximumAutomaticRetries < 0 || maximumAutomaticRetries > 3) throw new Error('Automatic retry limit must be between zero and three.')
  const unique = new Set(symbols)
  if (unique.size !== symbols.length) throw new Error('Requested symbol list contains duplicates.')
  if (inspectManifestSymbols(scan.manifest.map(item => item.symbol)).length) throw new Error('Prepared manifest contains invalid or duplicate symbols.')
  if (inspectManifestSymbols(symbols).length) throw new Error('Requested symbol list contains invalid or duplicate symbols.')
  const manifest = new Set(scan.manifest.map(item => item.symbol))
  if (symbols.some(symbol => !manifest.has(symbol))) throw new Error('Requested symbol is outside the prepared manifest.')
  const initialBatches: string[][] = []
  for (let i = 0; i < symbols.length; i += BATCH_SIZE) initialBatches.push(symbols.slice(i, i + BATCH_SIZE))
  const outcomes = new Map<string, SymbolOutcome>()
  let batchIndex = 0
  for (const initial of initialBatches) {
    let pending = [...initial]
    let attempt = 0
    while (pending.length > 0) {
      batchIndex++
      let result: SymbolOutcome[]
      try { result = validateReply(await send(scan, pending), scan, pending) }
      catch (error) { result = pending.map(symbol => failed(symbol, error instanceof Error ? error.message : 'Batch request failed.')) }
      for (const outcome of result) outcomes.set(outcome.symbol, outcome)
      onProgress({ index: batchIndex, total: initialBatches.length, symbols: pending, attempt, outcomes: result })
      const retry = result.filter((outcome): outcome is Extract<SymbolOutcome, { status: 'FAILED' }> => outcome.status === 'FAILED' && outcome.retryable).map(outcome => outcome.symbol)
      pending = attempt < maximumAutomaticRetries ? retry : []
      attempt++
    }
  }
  return symbols.map(symbol => outcomes.get(symbol) ?? failed(symbol, 'No outcome was recorded for this symbol.'))
}
