import { inspectManifestSymbols, type SymbolIssue } from '../../shared/symbol-validation'

export const LARAVEL_DEFAULT_EXCLUDED_BASES = ['BTC', 'ETH', 'DAI', 'FDUSD', 'PYUSD', 'TUSD', 'USDC', 'USDE', 'USDD', 'USDP', 'USTC'] as const

export interface InstrumentRecord { symbol?: string; baseCoin?: string; quoteCoin?: string; settleCoin?: string; contractType?: string; status?: string }
export interface TickerRecord { symbol?: string; lastPrice?: string | number | null; turnover24h?: string | number | null }
export interface MarketCandidate { symbol: string; baseCoin: string; price: number; turnover: number }
export interface MarketStages {
  totalInstrumentRecordsRetrieved: number
  activeLinearUsdtPerpetualInstruments: number
  excludedSymbols: number
  invalidOrOverLimitPrices: number
  pairsPassingPriceFilter: number
  pairsFailingOrMissingTurnover: number
  pairsPassingPriceAndTurnover: number
  customLaravelExclusionsSupported: false
  exclusionParityNote: string
}

export interface InstrumentEligibilityIssue { index: number; symbol?: string; reason: string }

export function activeUsdtPerpetualInstruments(instruments: InstrumentRecord[]) {
  const eligible: InstrumentRecord[] = []
  const issues: InstrumentEligibilityIssue[] = []

  instruments.forEach((instrument, index) => {
    // Dated linear futures are outside the scanner universe. Exclude them
    // before validating symbols because their official symbols include dates.
    if (instrument.contractType !== 'LinearPerpetual') return

    const quoteCoin = typeof instrument.quoteCoin === 'string' ? instrument.quoteCoin.toUpperCase() : undefined
    const settleCoin = typeof instrument.settleCoin === 'string' ? instrument.settleCoin.toUpperCase() : undefined

    if (quoteCoin === 'USDT' && instrument.status == null) {
      issues.push({ index, symbol: instrument.symbol, reason: 'missing status for USDT perpetual' })
      return
    }
    if (instrument.status !== 'Trading') return
    if (!quoteCoin) {
      issues.push({ index, symbol: instrument.symbol, reason: 'missing quoteCoin for Trading LinearPerpetual' })
      return
    }
    if (quoteCoin !== 'USDT') return
    if (!settleCoin) {
      issues.push({ index, symbol: instrument.symbol, reason: 'missing settleCoin for Trading USDT perpetual' })
      return
    }
    if (settleCoin !== 'USDT') return
    eligible.push(instrument)
  })

  // Validate only after contract metadata has excluded dated LinearFutures and
  // other ineligible linear instruments. Keep all eligible records in the
  // returned list so duplicate symbols remain visible to the caller.
  const symbolIssues: SymbolIssue[] = inspectManifestSymbols(eligible.map(instrument => instrument.symbol))
  return { instruments: eligible, issues, symbolIssues }
}

export function calculateMarketStages(instruments: InstrumentRecord[], tickerRows: TickerRecord[], maxPrice: number, minTurnover: number) {
  const tickers = new Map(tickerRows.filter(t => typeof t.symbol === 'string').map(t => [t.symbol!.toUpperCase(), t]))
  const { instruments: activePerpetuals } = activeUsdtPerpetualInstruments(instruments)
  const uniqueInstruments = [...new Map(activePerpetuals.filter(i => typeof i.symbol === 'string' && i.symbol).map(i => [i.symbol!.toUpperCase(), i])).values()]
  const active = uniqueInstruments.filter(i => i.status === 'Trading' && i.contractType === 'LinearPerpetual' && i.quoteCoin?.toUpperCase() === 'USDT' && i.settleCoin?.toUpperCase() === 'USDT' && typeof i.symbol === 'string' && i.symbol.toUpperCase().endsWith('USDT'))
  const excluded = active.filter(i => LARAVEL_DEFAULT_EXCLUDED_BASES.includes(((i.baseCoin || i.symbol!.slice(0, -4)).toUpperCase()) as typeof LARAVEL_DEFAULT_EXCLUDED_BASES[number]))
  const afterExclusions = active.filter(i => !excluded.includes(i))
  const pricePassing: MarketCandidate[] = []
  let invalidOrOverLimitPrices = 0
  for (const instrument of afterExclusions) {
    const symbol = instrument.symbol!.toUpperCase(), ticker = tickers.get(symbol), price = Number(ticker?.lastPrice)
    if (!Number.isFinite(price) || price <= 0 || price > maxPrice) { invalidOrOverLimitPrices++; continue }
    const rawTurnover = ticker?.turnover24h
    const turnover = rawTurnover === null || rawTurnover === undefined || (typeof rawTurnover === 'string' && rawTurnover.trim() === '') ? Number.NaN : Number(rawTurnover)
    pricePassing.push({ symbol, baseCoin: (instrument.baseCoin || symbol.slice(0, -4)).toUpperCase(), price, turnover })
  }
  const candidates = pricePassing.filter(candidate => Number.isFinite(candidate.turnover) && candidate.turnover >= minTurnover)
  const stages: MarketStages = {
    totalInstrumentRecordsRetrieved: instruments.length,
    activeLinearUsdtPerpetualInstruments: active.length,
    excludedSymbols: excluded.length,
    invalidOrOverLimitPrices,
    pairsPassingPriceFilter: pricePassing.length,
    pairsFailingOrMissingTurnover: pricePassing.length - candidates.length,
    pairsPassingPriceAndTurnover: candidates.length,
    customLaravelExclusionsSupported: false,
    exclusionParityNote: 'Nuxt applies Laravel default BTC/ETH/stablecoin exclusions. Laravel also supports configurable exclusion toggles and custom excluded_symbols; Nuxt does not currently mirror those per-strategy settings.',
  }
  return { stages, candidates, excludedSymbols: excluded.map(i => i.symbol!.toUpperCase()) }
}
