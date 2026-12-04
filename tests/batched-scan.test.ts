import { describe, expect, it } from 'vitest'
import { BATCH_SIZE, MAX_MANIFEST_SYMBOLS, calculateManifestHash, parseSettings, prepareScan, validateBatchSymbols, validatePreparedScan } from '../shared/scan-contract'
import { inspectManifestSymbols } from '../shared/symbol-validation'
import { collectInstrumentPages } from '../server/utils/instrument-pagination'
import { activeUsdtPerpetualInstruments, type TickerRecord } from '../server/utils/market-universe'
import type { PreparedScan, SymbolOutcome } from '../app/utils/scan-types'
import { BybitRequestError, evaluateBatch } from '../server/utils/scan-execution'
import { runSequentialBatches, scanStatus } from '../app/utils/batch-runner'
import { acquireProcessLock, releaseProcessLock } from '../server/utils/process-rate-limit'
import type { Evaluation } from '../server/utils/indicators'

const settings = { minimumTurnover: 250_000, maximumCoinPrice: 10, emaFilterEnabled: true, rsiMaximum: 65, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true }
const cutoff = Date.now() - 1_000
const instrument = (symbol: string) => ({ symbol, baseCoin: symbol.replace(/USDT$/, ''), quoteCoin: 'USDT', settleCoin: 'USDT', contractType: 'LinearPerpetual', status: 'Trading' })
const ticker = (symbol: string) => ({ symbol, lastPrice: '1', turnover24h: '500000' })
const names = (count: number) => Array.from({ length: count }, (_, i) => `COIN${i}USDT`)
const makeScan = (count = 9): PreparedScan => {
  const symbols = names(count)
  return prepareScan(symbols.map(instrument), symbols.map(ticker), settings, cutoff)
}
const evaluation: Evaluation = { ema100: 2, ema200: 1, haOpen: 1, haClose: 2, haIncreasePercent: 100, previousHaOpen: 2, previousHaClose: 1, previousHaColor: 'red', volume: 3, volumeSma: 2, rsi14: 60, rsiSma14: 55, qualified: true, reasons: [] }
const good = (scan: PreparedScan, symbol: string): SymbolOutcome => ({ symbol, status: 'EVALUATED', result: { ...scan.manifest.find(row => row.symbol === symbol)!, ...evaluation } })

describe('batched scan preparation and validation', () => {
  it('prepares a complete manifest and immutable settings/cutoff snapshot', () => {
    const symbols = names(9)
    const result = prepareScan(symbols.map(instrument), symbols.map(ticker), settings, cutoff)
    expect(result.expectedSymbolCount).toBe(9)
    expect(result.manifest.map(row => row.symbol)).toEqual(symbols)
    expect(result.asOfMs).toBe(cutoff)
    expect(result.settingsSnapshot).toEqual(settings)
    expect(Object.isFrozen(result.settingsSnapshot)).toBe(true)
    expect(validatePreparedScan(result).manifest).toHaveLength(9)
  })

  it('defaults, accepts, and validates the Heikin Ashi increase threshold', () => {
    expect(parseSettings({}).minimumHeikinAshiIncrease).toBe(5)
    expect(parseSettings({ minimumHeikinAshiIncrease: 7.25 }).minimumHeikinAshiIncrease).toBe(7.25)
    for (const value of [-1, Infinity, 'not-a-number']) {
      expect(() => parseSettings({ minimumHeikinAshiIncrease: value })).toThrow('Invalid minimumHeikinAshiIncrease.')
    }
  })

  it('defaults, accepts, and validates previous Heikin Ashi confirmation', () => {
    expect(parseSettings({}).requirePreviousHeikinAshiRedOrDoji).toBe(true)
    expect(parseSettings({ requirePreviousHeikinAshiRedOrDoji: false }).requirePreviousHeikinAshiRedOrDoji).toBe(false)
    expect(() => parseSettings({ requirePreviousHeikinAshiRedOrDoji: 'false' })).toThrow('Invalid requirePreviousHeikinAshiRedOrDoji.')
  })

  it('accepts valid one-character Bybit bases and hashes/counts the same canonical manifest', () => {
    const result = prepareScan([instrument('AUSDT')], [ticker('AUSDT')], settings, cutoff)
    expect(result.manifest.map(row => row.symbol)).toEqual(['AUSDT'])
    expect(result.expectedSymbolCount).toBe(result.manifest.length)
    expect(result.manifestHash).toBe(calculateManifestHash(result))
    expect(validatePreparedScan(result).manifest).toEqual(result.manifest)
    expect(inspectManifestSymbols(['AUSDT'])).toEqual([])
  })

  it('reports duplicate instrument and ticker source symbols instead of hiding them', () => {
    expect(() => prepareScan(
      [instrument('ALTUSDT'), instrument('ALTUSDT')], [ticker('ALTUSDT')], settings, cutoff,
    )).toThrow(/active USDT perpetual instruments contain invalid or duplicate symbols.*ALTUSDT.*index 1.*first seen at index 0/i)
  })

  it('rejects duplicate ticker symbols for eligible perpetual instruments', () => {
    expect(() => prepareScan(
      [instrument('ALTUSDT')], [ticker('ALTUSDT'), ticker('ALTUSDT')], settings, cutoff,
    )).toThrow(/ticker response contains invalid or duplicate symbols.*ALTUSDT.*index 1.*first seen at index 0/i)
  })

  it('rejects a malformed ticker symbol that can be associated with an eligible perpetual', () => {
    expect(() => prepareScan(
      [instrument('ALTUSDT')], [ticker('ALTUSDT'), ticker('ALTUSDT ')], settings, cutoff,
    )).toThrow(/ticker response contains invalid or duplicate symbols.*ALTUSDT.*invalid_format.*index 1/i)
  })

  it('reports invalid symbols in eligible perpetual instrument records', () => {
    expect(() => prepareScan(
      [{ ...instrument('ALTUSDT'), symbol: 'ALT-USDT' }], [ticker('ALT-USDT')], settings, cutoff,
    )).toThrow(/active USDT perpetual instruments contain invalid or duplicate symbols.*ALT-USDT.*invalid_format/i)
  })

  it('ignores dated futures and unidentifiable malformed ticker rows', () => {
    const tickerWithoutSymbol: TickerRecord = { lastPrice: '1', turnover24h: '500000' }
    const tickerWithBlankSymbol: TickerRecord = { symbol: '', lastPrice: '1', turnover24h: '500000' }
    const prepared = prepareScan(
      [instrument('ALTUSDT')],
      [ticker('ALTUSDT'), ticker('BTCUSDT-04DEC26'), tickerWithoutSymbol, tickerWithBlankSymbol],
      settings,
      cutoff,
    )

    expect(prepared.manifest.map(row => row.symbol)).toEqual(['ALTUSDT'])
    expect(prepared.marketCoverage.pairsPassingPriceAndTurnover).toBe(1)
  })

  it('keeps an absent eligible ticker as a market-data filter result', () => {
    const prepared = prepareScan([instrument('ALTUSDT')], [], settings, cutoff)

    expect(prepared.manifest).toEqual([])
    expect(prepared.marketCoverage.activeLinearUsdtPerpetualInstruments).toBe(1)
    expect(prepared.marketCoverage.invalidOrOverLimitPrices).toBe(1)
    expect(prepared.marketCoverage.pairsPassingPriceAndTurnover).toBe(0)
  })

  it('filters dated futures and non-eligible instruments before symbol validation', () => {
    const instruments = [
      instrument('BTCUSDT'),
      { ...instrument('BTCUSDT-04DEC26'), contractType: 'LinearFutures' },
      instrument('ALTUSDT'),
      { ...instrument('ALT-USDT'), status: 'PendingOpen' },
      { ...instrument('DOGEUSDC'), quoteCoin: 'USDC', settleCoin: 'USDC' },
    ]
    const prepared = prepareScan(instruments, instruments.map(row => ticker(row.symbol!)), settings, cutoff)
    expect(prepared.manifest.map(row => row.symbol)).toEqual(['ALTUSDT'])
    expect(prepared.marketCoverage.totalInstrumentRecordsRetrieved).toBe(5)
    expect(prepared.marketCoverage.activeLinearUsdtPerpetualInstruments).toBe(2)
    expect(prepared.marketCoverage.excludedSymbols).toBe(1)
  })

  it('keeps eligibility filtering before strict symbol validation and does not deduplicate eligible records', () => {
    const duplicate = instrument('ALTUSDT')
    const selected = activeUsdtPerpetualInstruments([
      instrument('BTCUSDT'),
      { ...instrument('BTCUSDT-04DEC26'), contractType: 'LinearFutures' },
      duplicate,
      { ...instrument('ALT-USDT'), status: 'PendingOpen' },
      { ...instrument('DOGEUSDC'), quoteCoin: 'USDC', settleCoin: 'USDC' },
      { ...duplicate },
      { ...instrument('BAD-USDT') },
    ])

    expect(selected.instruments.map(row => row.symbol)).toEqual(['BTCUSDT', 'ALTUSDT', 'ALTUSDT', 'BAD-USDT'])
    expect(selected.issues).toEqual([])
    expect(selected.symbolIssues).toEqual([
      { index: 2, symbol: 'ALTUSDT', reason: 'duplicate', duplicateOfIndex: 1 },
      { index: 3, symbol: 'BAD-USDT', reason: 'invalid_format' },
    ])
  })

  it('collects every instrument page before filtering dated futures from the manifest', async () => {
    const pages = [
      [instrument('BTCUSDT'), { ...instrument('BTCUSDT-04DEC26'), contractType: 'LinearFutures' }, instrument('ALTUSDT')],
      [
        { ...instrument('BTCUSDT-11DEC26'), contractType: 'LinearFutures' },
        { ...instrument('DOGEUSDT-25DEC26'), contractType: 'LinearFutures' },
        { ...instrument('ETHUSDT-24SEP27'), contractType: 'LinearFutures' },
        { ...instrument('ALT-USDT'), status: 'PendingOpen' },
      ],
      [{ ...instrument('DOGEUSDC'), quoteCoin: 'USDC', settleCoin: 'USDC' }],
    ]
    const requestedCursors: (string | undefined)[] = []
    const records = await collectInstrumentPages(async cursor => {
      requestedCursors.push(cursor)
      const pageIndex = requestedCursors.length - 1
      return { list: pages[pageIndex]!, ...(pageIndex < pages.length - 1 ? { nextPageCursor: `cursor-${pageIndex + 1}` } : {}) }
    })

    const prepared = prepareScan(records, records.map(row => ticker(row.symbol!)), settings, cutoff)
    expect(requestedCursors).toEqual([undefined, 'cursor-1', 'cursor-2'])
    expect(records).toHaveLength(8)
    expect(prepared.marketCoverage.totalInstrumentRecordsRetrieved).toBe(8)
    expect(prepared.marketCoverage.activeLinearUsdtPerpetualInstruments).toBe(2)
    expect(prepared.manifest.map(row => row.symbol)).toEqual(['ALTUSDT'])
  })

  it('fails closed on malformed symbols in active USDT perpetuals', () => {
    expect(() => prepareScan(
      [instrument('ALT-USDT')], [ticker('ALT-USDT')], settings, cutoff,
    )).toThrow(/active USDT perpetual instruments contain invalid or duplicate symbols.*ALT-USDT.*invalid_format/i)
  })

  it('reports invalid manifest symbols with their index and reason', () => {
    const invalid = inspectManifestSymbols(['ALT-USDT', 'ALTUSDT', 'ALTUSDT'])
    expect(invalid).toEqual([
      { index: 0, symbol: 'ALT-USDT', reason: 'invalid_format' },
      { index: 2, symbol: 'ALTUSDT', reason: 'duplicate', duplicateOfIndex: 1 },
    ])
    expect(() => prepareScan([instrument('ALT-USDT')], [ticker('ALT-USDT')], settings, cutoff))
      .toThrow(/active USDT perpetual instruments contain invalid or duplicate symbols.*ALT-USDT.*invalid_format/i)
  })

  it('rejects modified snapshot data and expected-count omissions', () => {
    const prepared = makeScan()
    expect(() => validatePreparedScan({ ...prepared, asOfMs: prepared.asOfMs + 1 })).toThrow(/hash/)
    expect(() => validatePreparedScan({ ...prepared, expectedSymbolCount: 8 })).toThrow(/count/)
  })

  it('fails explicitly rather than truncating an unsupported market universe', () => {
    const symbols = names(MAX_MANIFEST_SYMBOLS + 1)
    expect(() => prepareScan(symbols.map(instrument), symbols.map(ticker), settings, cutoff)).toThrow(/no symbols were omitted/)
  })

  it('rejects oversized, duplicate, invalid, and unexpected batch symbols', () => {
    const prepared = makeScan(9)
    expect(BATCH_SIZE).toBe(8)
    expect(() => validateBatchSymbols(prepared, names(9))).toThrow(/between 1 and 8/)
    expect(() => validateBatchSymbols(prepared, ['COIN0USDT', 'COIN0USDT'])).toThrow(/duplicate.*index 1.*first seen at index 0/i)
    expect(() => validateBatchSymbols(prepared, ['bad symbol'])).toThrow(/invalid_format.*index 0/i)
    expect(() => validateBatchSymbols(prepared, ['OTHERUSDT'])).toThrow(/not in the prepared manifest/)
  })
})

describe('batch evaluation outcomes', () => {
  it('passes the same cutoff and settings snapshot to every symbol in every batch', async () => {
    const prepared = prepareScan(names(9).map(instrument), names(9).map(ticker), { ...settings, minimumHeikinAshiIncrease: 7.25, requirePreviousHeikinAshiRedOrDoji: false }, cutoff), observed: { symbol: string; asOf: number; settings: typeof settings }[] = []
    const evaluator = async (candidate: { symbol: string }, selected: typeof settings, asOfMs: number) => {
      observed.push({ symbol: candidate.symbol, asOf: asOfMs, settings: selected })
      return evaluation
    }
    const first = await evaluateBatch(prepared, names(8), evaluator)
    const second = await evaluateBatch(prepared, ['COIN8USDT'], evaluator)
    expect(first).toHaveLength(8); expect(second).toHaveLength(1)
    expect(observed.every(item => item.asOf === prepared.asOfMs && item.settings === prepared.settingsSnapshot && item.settings.minimumHeikinAshiIncrease === 7.25 && item.settings.requirePreviousHeikinAshiRedOrDoji === false)).toBe(true)
  })

  it('returns insufficient history and retryable/non-retryable failures explicitly', async () => {
    const prepared = makeScan(3)
    const outcomes = await evaluateBatch(prepared, names(3), async candidate => {
      if (candidate.symbol === 'COIN0USDT') throw new Error('insufficient_closed_candles')
      if (candidate.symbol === 'COIN1USDT') throw new BybitRequestError('Bybit unavailable', true)
      throw new Error('bad response schema')
    })
    expect(outcomes).toEqual([
      { symbol: 'COIN0USDT', status: 'INSUFFICIENT_HISTORY', reason: 'insufficient_closed_candles' },
      { symbol: 'COIN1USDT', status: 'FAILED', retryable: true, reason: 'Bybit unavailable' },
      { symbol: 'COIN2USDT', status: 'FAILED', retryable: false, reason: 'bad response schema' },
    ])
  })

  it('marks unstarted symbols retryable if the batch budget is exhausted', async () => {
    const prepared = makeScan(2)
    const outcomes = await evaluateBatch(prepared, names(2), async () => evaluation, -1)
    expect(outcomes).toEqual(names(2).map(symbol => ({ symbol, status: 'FAILED', retryable: true, reason: 'Batch time budget reached before evaluation.' })))
  })
})

describe('browser sequential batching and scan status', () => {
  it('serializes requests and retries only unresolved retryable symbols', async () => {
    const prepared = makeScan(9), calls: string[][] = [], completed: string[] = []
    let activeRequests = 0, maxActive = 0
    const send = async (scan: PreparedScan, symbols: string[]) => {
      calls.push([...symbols]); activeRequests++; maxActive = Math.max(maxActive, activeRequests)
      await Promise.resolve()
      activeRequests--
      const outcomes = symbols.map(symbol => {
        if (symbol === 'COIN3USDT' && calls.filter(batch => batch.includes(symbol)).length === 1) return { symbol, status: 'FAILED', retryable: true, reason: 'temporary' } as const
        return good(scan, symbol)
      })
      return { scanId: scan.scanId, manifestHash: scan.manifestHash, asOfMs: scan.asOfMs, outcomes }
    }
    const outcomes = await runSequentialBatches(prepared, names(9), send, progress => {
      for (const item of progress.outcomes) if (item.status === 'EVALUATED') completed.push(item.symbol)
    })
    expect(calls.map(call => call.length)).toEqual([8, 1, 1])
    expect(calls[1]).toEqual(['COIN3USDT'])
    expect(calls[2]).toEqual(['COIN8USDT'])
    expect(maxActive).toBe(1)
    expect(outcomes).toHaveLength(9)
    expect(new Set(outcomes.map(item => item.symbol)).size).toBe(9)
    expect(completed.filter(symbol => symbol !== 'COIN3USDT')).toHaveLength(8)
    expect(completed.filter(symbol => symbol === 'COIN3USDT')).toHaveLength(1)
    expect(scanStatus(names(9), outcomes)).toBe('COMPLETE')
  })

  it('never accepts missing, duplicate, unexpected, cutoff-mismatched or failed outcomes as complete', async () => {
    const prepared = makeScan(2), symbols = names(2)
    const respond = async (outcomes: unknown[], asOfMs = prepared.asOfMs) => runSequentialBatches(prepared, symbols, async () => ({ scanId: prepared.scanId, manifestHash: prepared.manifestHash, asOfMs, outcomes }))
    const missing = await respond([good(prepared, symbols[0]!)] as SymbolOutcome[])
    expect(missing.find(item => item.symbol === symbols[1])?.status).toBe('FAILED')
    expect(scanStatus(symbols, missing)).toBe('INCOMPLETE')
    const duplicate = await respond([good(prepared, symbols[0]!), good(prepared, symbols[0]!)])
    expect(duplicate.every(item => item.status === 'FAILED')).toBe(true)
    const unexpected = await respond([good(prepared, symbols[0]!), good(prepared, 'OTHERUSDT')])
    expect(unexpected.every(item => item.status === 'FAILED')).toBe(true)
    const wrongCutoff = await respond([good(prepared, symbols[0]!), good(prepared, symbols[1]!)], prepared.asOfMs + 1)
    expect(wrongCutoff.every(item => item.status === 'FAILED')).toBe(true)
    const partial = [good(prepared, symbols[0]!), { symbol: symbols[1]!, status: 'FAILED', retryable: false, reason: 'fatal' } as const]
    expect(scanStatus(symbols, partial)).toBe('INCOMPLETE')
    expect(scanStatus(symbols, [good(prepared, symbols[0]!)])).toBe('INCOMPLETE')
  })

  it('treats insufficient-history as resolved but never qualified', () => {
    const prepared = makeScan(2)
    const outcomes: SymbolOutcome[] = [good(prepared, 'COIN0USDT'), { symbol: 'COIN1USDT', status: 'INSUFFICIENT_HISTORY', reason: 'insufficient_closed_candles' }]
    expect(scanStatus(names(2), outcomes)).toBe('COMPLETE')
    expect(outcomes[1]?.status).toBe('INSUFFICIENT_HISTORY')
  })

  it('blocks overlapping batches within one warm function instance', () => {
    const key = 'test:batch-lock'
    expect(acquireProcessLock(key)).toBe(true)
    expect(acquireProcessLock(key)).toBe(false)
    releaseProcessLock(key)
    expect(acquireProcessLock(key)).toBe(true)
    releaseProcessLock(key)
  })
})
