import { createHash, randomUUID } from 'node:crypto'
import { activeUsdtPerpetualInstruments, calculateMarketStages, type InstrumentRecord, type MarketCandidate, type TickerRecord } from '../server/utils/market-universe'
import type { Settings } from '../server/utils/indicators'
import { DEFAULT_STRATEGY_SETTINGS } from '../app/utils/strategy-config'
import { BATCH_SIZE, MAX_MANIFEST_SYMBOLS, type PreparedScan, type SymbolOutcome } from '../app/utils/scan-types'
import { formatSymbolIssues, inspectDuplicateSourceSymbols, inspectManifestSymbols } from './symbol-validation'
export { BATCH_SIZE, MAX_MANIFEST_SYMBOLS }
export type { PreparedScan, SymbolOutcome } from '../app/utils/scan-types'

export class ScanValidationError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); this.name = 'ScanValidationError' }
}

export function parseSettings(input: unknown): Settings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ScanValidationError('Strategy settings are required.')
  const body = input as Record<string, unknown>
  const readNumber = (key: keyof Settings, min: number, max: number) => {
    const value = Number(body[key] ?? DEFAULT_STRATEGY_SETTINGS[key])
    if (!Number.isFinite(value) || value < min || value > max) throw new ScanValidationError(`Invalid ${key}.`)
    return value
  }
  const emaFilterEnabled = body.emaFilterEnabled ?? DEFAULT_STRATEGY_SETTINGS.emaFilterEnabled
  if (typeof emaFilterEnabled !== 'boolean') throw new ScanValidationError('Invalid emaFilterEnabled.')
  const requirePreviousHeikinAshiRedOrDoji = body.requirePreviousHeikinAshiRedOrDoji ?? DEFAULT_STRATEGY_SETTINGS.requirePreviousHeikinAshiRedOrDoji
  if (typeof requirePreviousHeikinAshiRedOrDoji !== 'boolean') throw new ScanValidationError('Invalid requirePreviousHeikinAshiRedOrDoji.')
  return {
    minimumTurnover: readNumber('minimumTurnover', 0, 1e15),
    maximumCoinPrice: readNumber('maximumCoinPrice', 0.00000001, 1e12),
    emaFilterEnabled,
    rsiMaximum: readNumber('rsiMaximum', 0, 100),
    minimumHeikinAshiIncrease: readNumber('minimumHeikinAshiIncrease', 0, 1e6),
    requirePreviousHeikinAshiRedOrDoji,
  }
}

function canonicalCore(scan: Omit<PreparedScan, 'manifestHash' | 'marketCoverage'> | PreparedScan) {
  return JSON.stringify({
    scanId: scan.scanId,
    asOfMs: scan.asOfMs,
    expectedSymbolCount: scan.expectedSymbolCount,
    settingsSnapshot: scan.settingsSnapshot,
    manifest: scan.manifest.map(({ symbol, baseCoin, price, turnover }) => ({ symbol, baseCoin, price, turnover })),
  })
}

export function calculateManifestHash(scan: Omit<PreparedScan, 'manifestHash' | 'marketCoverage'> | PreparedScan) {
  return createHash('sha256').update(canonicalCore(scan)).digest('hex')
}

export function prepareScan(
  instruments: InstrumentRecord[], tickers: TickerRecord[], settings: Settings, asOfMs = Date.now(),
): PreparedScan {
  const eligibility = activeUsdtPerpetualInstruments(instruments)
  if (eligibility.issues.length) {
    const details = eligibility.issues.slice(0, 20).map(issue => `${JSON.stringify(issue.symbol ?? '<missing symbol>')}: ${issue.reason} at instrument index ${issue.index}`)
    const remainder = eligibility.issues.length > 20 ? `; and ${eligibility.issues.length - 20} more` : ''
    throw new ScanValidationError(`Bybit Trading LinearPerpetual records contain incomplete eligibility fields: ${details.join('; ')}${remainder}.`, 502)
  }

  if (eligibility.symbolIssues.length) throw new ScanValidationError(formatSymbolIssues('Bybit active USDT perpetual instruments contain invalid or duplicate symbols', eligibility.symbolIssues), 502)

  const eligibleSymbols = new Set(eligibility.instruments.map(instrument => instrument.symbol!.toUpperCase()))
  // Only ticker rows that can be associated with a validated eligible
  // perpetual enter validation and market filtering. Symbol-less or unrelated
  // records (including dated futures) cannot be attributed to these markets;
  // a missing eligible ticker remains a missing price in calculateMarketStages.
  const eligibleTickers = tickers.filter(ticker => typeof ticker.symbol === 'string' && eligibleSymbols.has(ticker.symbol.trim().toUpperCase()))
  const tickerDuplicates = inspectDuplicateSourceSymbols(eligibleTickers.map(ticker => ticker.symbol))
  if (tickerDuplicates.length) throw new ScanValidationError(formatSymbolIssues('Bybit ticker response contains invalid or duplicate symbols', tickerDuplicates), 502)

  const { stages, candidates, excludedSymbols } = calculateMarketStages(instruments, eligibleTickers, settings.maximumCoinPrice, settings.minimumTurnover)
  if (candidates.length > MAX_MANIFEST_SYMBOLS) throw new ScanValidationError('Eligible market universe exceeds the supported manifest size; no symbols were omitted.', 503)
  const manifest = [...candidates].sort((left, right) => left.symbol.localeCompare(right.symbol))
  const manifestIssues = inspectManifestSymbols(manifest.map(candidate => candidate.symbol))
  if (manifestIssues.length) throw new ScanValidationError(formatSymbolIssues('Prepared Bybit manifest contains invalid or duplicate symbols', manifestIssues), 502)
  const core = {
    scanId: randomUUID(), asOfMs, expectedSymbolCount: manifest.length,
    settingsSnapshot: Object.freeze({ ...settings }), manifest,
    preparedAt: new Date(asOfMs).toISOString(),
  }
  return { ...core, manifestHash: calculateManifestHash(core), marketCoverage: { ...stages, excludedSymbolList: excludedSymbols } }
}

export function validatePreparedScan(input: unknown): PreparedScan {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ScanValidationError('Prepared scan is missing or invalid.')
  const scan = input as PreparedScan
  if (typeof scan.scanId !== 'string' || !/^[0-9a-f-]{36}$/i.test(scan.scanId)) throw new ScanValidationError('Invalid scan identifier.')
  if (!Number.isSafeInteger(scan.asOfMs) || scan.asOfMs < 1 || scan.asOfMs > Date.now() + 60_000) throw new ScanValidationError('Invalid scan candle cutoff.')
  if (!Array.isArray(scan.manifest) || scan.manifest.length > MAX_MANIFEST_SYMBOLS) throw new ScanValidationError('Invalid or oversized scan manifest.')
  if (scan.expectedSymbolCount !== scan.manifest.length) throw new ScanValidationError('Manifest count does not match expected symbol count.')
  if (typeof scan.manifestHash !== 'string' || !/^[a-f0-9]{64}$/.test(scan.manifestHash)) throw new ScanValidationError('Invalid manifest hash.')
  const settings = parseSettings(scan.settingsSnapshot)
  if (JSON.stringify(settings) !== JSON.stringify(scan.settingsSnapshot)) throw new ScanValidationError('Strategy settings snapshot is invalid.')
  const symbolIssues = inspectManifestSymbols(scan.manifest.map(row => row && typeof row === 'object' ? row.symbol : row))
  if (symbolIssues.length) throw new ScanValidationError(formatSymbolIssues('Manifest contains invalid or duplicate symbols', symbolIssues))
  for (const row of scan.manifest) {
    if (!row || typeof row !== 'object') throw new ScanValidationError('Manifest contains an invalid entry.')
    if (typeof row.baseCoin !== 'string' || !Number.isFinite(row.price) || row.price <= 0 || !Number.isFinite(row.turnover) || row.turnover < 0) throw new ScanValidationError(`Manifest data is invalid for ${row.symbol}.`)
  }
  if (calculateManifestHash(scan) !== scan.manifestHash) throw new ScanValidationError('Prepared scan snapshot does not match its manifest hash.')
  return scan
}

export function validateBatchSymbols(scan: PreparedScan, input: unknown): string[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > BATCH_SIZE) throw new ScanValidationError(`A batch must contain between 1 and ${BATCH_SIZE} symbols.`)
  const manifestSymbols = new Set(scan.manifest.map(candidate => candidate.symbol))
  const symbolIssues = inspectManifestSymbols(input)
  if (symbolIssues.length) throw new ScanValidationError(formatSymbolIssues('Batch contains invalid or duplicate symbols', symbolIssues))
  for (const symbol of input) {
    if (!manifestSymbols.has(symbol)) throw new ScanValidationError(`Symbol ${symbol} is not in the prepared manifest.`)
  }
  return input as string[]
}

export function makeMissingOutcomes(symbols: string[], reason: string, retryable = true): SymbolOutcome[] {
  return symbols.map(symbol => ({ symbol, status: 'FAILED', retryable, reason }))
}
