import { describe, expect, it } from 'vitest'
import { prepareScan } from '../shared/scan-contract'
// @ts-expect-error The coordinator is deliberately dependency-free JavaScript for GitHub Actions.
import { CoordinatorIncompleteError, isRetryableHttpStatus, runAutomatedCoordinator } from '../.github/scripts/automated-scan-coordinator.mjs'

const settings = { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 100, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true }
const instrument = (symbol: string) => ({ symbol, baseCoin: symbol.replace(/USDT$/, ''), quoteCoin: 'USDT', settleCoin: 'USDT', contractType: 'LinearPerpetual', status: 'Trading' })
const ticker = (symbol: string) => ({ symbol, lastPrice: '1', turnover24h: '500000' })
const names = (count: number) => Array.from({ length: count }, (_, index) => 'COORD' + index + 'USDT')
const scan = (count: number) => {
  const symbols = names(count)
  return prepareScan(symbols.map(instrument), symbols.map(ticker), settings, Date.now() - 1_000)
}
const evaluated = (prepared: ReturnType<typeof scan>, symbol: string) => ({
  symbol,
  status: 'EVALUATED',
  result: {
    ...prepared.manifest.find(item => item.symbol === symbol)!,
    ema100: null, ema200: null, haOpen: 1, haClose: 1.1, haIncreasePercent: 10,
    previousHaOpen: 1, previousHaClose: 0.9, previousHaColor: 'red',
    volume: 2, volumeSma: 1, rsi14: 60, rsiSma14: 55, qualified: true, reasons: [],
  },
})
const response = (status: number, body: unknown) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
})
const quietLogger = { log: () => undefined, error: () => undefined }

function coordinator(prepared: ReturnType<typeof scan>, handler: (path: string, body: Record<string, unknown> | undefined) => Promise<unknown> | unknown) {
  const calls: { path: string; body: Record<string, unknown> | undefined }[] = []
  return {
    calls,
    run: () => runAutomatedCoordinator({
      baseUrl: 'https://scanner.example',
      secret: 'secret',
      logger: quietLogger,
      fetchImpl: async (url: string, init: { body?: string }) => {
        const path = new URL(url).pathname
        const body = init.body ? JSON.parse(init.body) as Record<string, unknown> : undefined
        calls.push({ path, body })
        return handler(path, body) as ReturnType<typeof response>
      },
    }),
  }
}

function completeBatch(prepared: ReturnType<typeof scan>, symbols: string[]) {
  return {
    scanId: prepared.scanId,
    manifestHash: prepared.manifestHash,
    asOfMs: prepared.asOfMs,
    outcomes: symbols.map(symbol => evaluated(prepared, symbol)),
  }
}

describe('GitHub automated scan coordinator', () => {
  it('retries transient HTTP failures, but not permanent HTTP failures', async () => {
    expect(isRetryableHttpStatus(503)).toBe(true)
    expect(isRetryableHttpStatus(400)).toBe(false)
    expect(isRetryableHttpStatus(401)).toBe(false)
    expect(isRetryableHttpStatus(403)).toBe(false)
    expect(isRetryableHttpStatus(409)).toBe(false)
    expect(isRetryableHttpStatus(413)).toBe(false)
    const prepared = scan(1)
    let transientAttempts = 0
    const transient = coordinator(prepared, (path, body) => {
      if (path.endsWith('/prepare')) return response(200, prepared)
      if (path.endsWith('/batch')) {
        transientAttempts++
        return transientAttempts === 1 ? response(429, { status: 'RATE_LIMITED' }) : response(200, completeBatch(prepared, body!.symbols as string[]))
      }
      return response(200, { status: 'COMPLETE', scanId: prepared.scanId })
    })
    await transient.run()
    expect(transientAttempts).toBe(2)
    expect(transient.calls.filter(call => call.path.endsWith('/complete'))).toHaveLength(1)

    const permanent = coordinator(prepared, path => {
      if (path.endsWith('/prepare')) return response(200, prepared)
      return response(400, { status: 'INVALID' })
    })
    await expect(permanent.run()).rejects.toBeInstanceOf(CoordinatorIncompleteError)
    expect(permanent.calls.filter(call => call.path.endsWith('/batch'))).toHaveLength(1)
    expect(permanent.calls.filter(call => call.path.endsWith('/complete'))).toHaveLength(0)
  })

  it('retries network and timeout failures, but never treats malformed responses as resolved', async () => {
    const prepared = scan(1)
    let attempts = 0
    const network = coordinator(prepared, (path, body) => {
      if (path.endsWith('/prepare')) return response(200, prepared)
      if (path.endsWith('/batch')) {
        attempts++
        if (attempts === 1) throw new DOMException('request timed out', 'TimeoutError')
        return response(200, completeBatch(prepared, body!.symbols as string[]))
      }
      return response(200, { status: 'COMPLETE', scanId: prepared.scanId })
    })
    await network.run()
    expect(attempts).toBe(2)

    const malformed = coordinator(prepared, path => {
      if (path.endsWith('/prepare')) return response(200, prepared)
      if (path.endsWith('/batch')) return { status: 200, ok: true, json: async () => { throw new SyntaxError('bad JSON') } }
      return response(200, { status: 'COMPLETE', scanId: prepared.scanId })
    })
    await expect(malformed.run()).rejects.toBeInstanceOf(CoordinatorIncompleteError)
    expect(malformed.calls.filter(call => call.path.endsWith('/batch'))).toHaveLength(1)
    expect(malformed.calls.filter(call => call.path.endsWith('/complete'))).toHaveLength(0)
  })

  it('rejects missing or duplicate batch outcomes without calling completion', async () => {
    const prepared = scan(2)
    const duplicate = coordinator(prepared, (path, body) => {
      if (path.endsWith('/prepare')) return response(200, prepared)
      if (path.endsWith('/batch')) {
        const symbol = (body!.symbols as string[])[0]!
        return response(200, { ...completeBatch(prepared, [symbol]), outcomes: [evaluated(prepared, symbol), evaluated(prepared, symbol)] })
      }
      return response(200, { status: 'COMPLETE', scanId: prepared.scanId })
    })
    await expect(duplicate.run()).rejects.toBeInstanceOf(CoordinatorIncompleteError)
    expect(duplicate.calls.filter(call => call.path.endsWith('/complete'))).toHaveLength(0)

    const missing = coordinator(prepared, path => {
      if (path.endsWith('/prepare')) return response(200, prepared)
      if (path.endsWith('/batch')) return response(200, { scanId: prepared.scanId, manifestHash: prepared.manifestHash, asOfMs: prepared.asOfMs, outcomes: [] })
      return response(200, { status: 'COMPLETE', scanId: prepared.scanId })
    })
    await expect(missing.run()).rejects.toBeInstanceOf(CoordinatorIncompleteError)
    expect(missing.calls.filter(call => call.path.endsWith('/complete'))).toHaveLength(0)
  })

  it('retries only unresolved retryable outcomes and preserves earlier resolved outcomes', async () => {
    const prepared = scan(2)
    const batchSymbols: string[][] = []
    let completeBody: Record<string, unknown> | undefined
    const run = coordinator(prepared, (path, body) => {
      if (path.endsWith('/prepare')) return response(200, prepared)
      if (path.endsWith('/batch')) {
        const symbols = body!.symbols as string[]
        batchSymbols.push(symbols)
        if (batchSymbols.length === 1) {
          return response(200, {
            scanId: prepared.scanId, manifestHash: prepared.manifestHash, asOfMs: prepared.asOfMs,
            outcomes: [evaluated(prepared, symbols[0]!), { symbol: symbols[1]!, status: 'FAILED', retryable: true, reason: 'temporary' }],
          })
        }
        return response(200, completeBatch(prepared, symbols))
      }
      completeBody = body
      return response(200, { status: 'COMPLETE', scanId: prepared.scanId })
    })
    await run.run()
    expect(batchSymbols).toEqual([names(2), [names(2)[1]!]])
    expect((completeBody!.compactOutcomes as unknown[][])).toHaveLength(2)
    expect((completeBody!.compactOutcomes as unknown[][]).every(outcome => outcome[0] === 0)).toBe(true)
  })

  it('calls completion only after every manifest symbol has one resolved outcome', async () => {
    const prepared = scan(9)
    let completionCalls = 0
    const run = coordinator(prepared, (path, body) => {
      if (path.endsWith('/prepare')) return response(200, prepared)
      if (path.endsWith('/batch')) return response(200, completeBatch(prepared, body!.symbols as string[]))
      completionCalls++
      expect((body!.compactOutcomes as unknown[][])).toHaveLength(9)
      return response(200, { status: 'COMPLETE', scanId: prepared.scanId })
    })
    await run.run()
    expect(run.calls.filter(call => call.path.endsWith('/batch')).map(call => (call.body!.symbols as string[]).length)).toEqual([8, 1])
    expect(completionCalls).toBe(1)
  })

  it('keeps the full 5,000-symbol completion request within the 1.5 MB body limit', async () => {
    const prepared = scan(5_000)
    let completionBodySize = 0
    const run = coordinator(prepared, (path, body) => {
      if (path.endsWith('/prepare')) return response(200, prepared)
      if (path.endsWith('/batch')) return response(200, completeBatch(prepared, body!.symbols as string[]))
      completionBodySize = Buffer.byteLength(JSON.stringify(body))
      return response(200, { status: 'COMPLETE', scanId: prepared.scanId })
    })
    await run.run()
    expect(completionBodySize).toBeLessThanOrEqual(1_500_000)
  })
})
