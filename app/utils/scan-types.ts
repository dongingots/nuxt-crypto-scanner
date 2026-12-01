import type { Evaluation, Settings } from '../../server/utils/indicators'

export const BATCH_SIZE = 8
export const MAX_MANIFEST_SYMBOLS = 5_000
export interface ManifestEntry { symbol: string; baseCoin: string; price: number; turnover: number }
export interface MarketCoverageSnapshot {
  totalInstrumentRecordsRetrieved: number; activeLinearUsdtPerpetualInstruments: number; excludedSymbols: number
  invalidOrOverLimitPrices: number; pairsPassingPriceFilter: number; pairsFailingOrMissingTurnover: number
  pairsPassingPriceAndTurnover: number; customLaravelExclusionsSupported: false; exclusionParityNote: string
  excludedSymbolList: string[]
}
export interface PreparedScan {
  scanId: string; manifestHash: string; asOfMs: number; expectedSymbolCount: number
  settingsSnapshot: Settings; manifest: ManifestEntry[]; preparedAt: string; marketCoverage: MarketCoverageSnapshot
}
export type SymbolOutcome =
  | { symbol: string; status: 'EVALUATED'; result: ManifestEntry & Evaluation }
  | { symbol: string; status: 'INSUFFICIENT_HISTORY'; reason: string }
  | { symbol: string; status: 'FAILED'; retryable: boolean; reason: string }
