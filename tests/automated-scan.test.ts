import { describe, expect, it } from 'vitest'
import { prepareScan } from '../shared/scan-contract'
import { acquireAutomatedTrigger, completeAutomatedTrigger, formatDiscordNotification, handleAutomatedScanRequest, isAutomatedRequestAuthorized, notifyCompletedAutomatedScan, releaseAutomatedTrigger, runAutomatedScan, sendDiscordNotification, type AutomatedEndpointDependencies } from '../server/utils/automated-scan'
import type { Evaluation } from '../server/utils/indicators'
import type { PreparedScan, SymbolOutcome } from '../app/utils/scan-types'

const settings = { minimumTurnover: 0, maximumCoinPrice: 10, emaFilterEnabled: false, rsiMaximum: 100, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true }
const instrument = (symbol: string) => ({ symbol, baseCoin: symbol.replace(/USDT$/, ''), quoteCoin: 'USDT', settleCoin: 'USDT', contractType: 'LinearPerpetual', status: 'Trading' })
const ticker = (symbol: string) => ({ symbol, lastPrice: '1', turnover24h: '500000' })
const names = (count: number) => Array.from({ length: count }, (_, index) => `AUTO${index}USDT`)
const scan = (count: number): PreparedScan => {
  const symbols = names(count)
  return prepareScan(symbols.map(instrument), symbols.map(ticker), settings, Date.now() - 1_000)
}
const evaluation: Evaluation = { ema100: 2, ema200: 1, haOpen: 1, haClose: 1.1, haIncreasePercent: 10, previousHaOpen: 1, previousHaClose: 0.9, previousHaColor: 'red', volume: 2, volumeSma: 1, rsi14: 60, rsiSma14: 55, qualified: true, reasons: [] }
const evaluated = (prepared: PreparedScan, symbols: string[]): SymbolOutcome[] => symbols.map(symbol => ({ symbol, status: 'EVALUATED', result: { ...prepared.manifest.find(item => item.symbol === symbol)!, ...evaluation } }))
const endpointHarness = (overrides: Partial<AutomatedEndpointDependencies> = {}) => {
  const running = new Set<string>(), completed = new Set<string>(), prepared = scan(1)
  const dependencies: AutomatedEndpointDependencies = {
    secret: 'secret', webhookUrl: 'https://discord.example/webhook', authorization: 'Bearer secret', now: () => 14_700_000,
    getSettings: () => settings,
    prepare: async () => prepared,
    evaluate: async (receivedScan, symbols) => evaluated(receivedScan, symbols),
    notify: async () => undefined,
    acquireTrigger: key => !running.has(key) && !completed.has(key) && (running.add(key), true),
    completeTrigger: key => { running.delete(key); completed.add(key) },
    releaseTrigger: key => { running.delete(key) },
    ...overrides,
  }
  return { dependencies, running, completed }
}

describe('automated scan authentication and trigger protection', () => {
  it('rejects missing and invalid authorization tokens while accepting the configured bearer token', () => {
    expect(isAutomatedRequestAuthorized(undefined, 'secret')).toBe(false)
    expect(isAutomatedRequestAuthorized('Bearer wrong', 'secret')).toBe(false)
    expect(isAutomatedRequestAuthorized('Basic secret', 'secret')).toBe(false)
    expect(isAutomatedRequestAuthorized('Bearer secret', 'secret')).toBe(true)
  })

  it('prevents duplicate automated triggers in the same process', () => {
    const key = `automated-test:${Date.now()}`
    expect(acquireAutomatedTrigger(key)).toBe(true)
    expect(acquireAutomatedTrigger(key)).toBe(false)
    releaseAutomatedTrigger(key)
    expect(acquireAutomatedTrigger(key)).toBe(true)
    completeAutomatedTrigger(key)
    expect(acquireAutomatedTrigger(key)).toBe(false)
  })
})

describe('automated scan orchestration', () => {
  it('completes all batches with one immutable scan snapshot', async () => {
    const prepared = scan(9), observed: { symbols: string[]; scan: PreparedScan }[] = []
    const result = await runAutomatedScan(async () => prepared, async (receivedScan, symbols) => {
      observed.push({ scan: receivedScan, symbols })
      return evaluated(receivedScan, symbols)
    })
    expect(result.status).toBe('COMPLETE')
    expect(observed.map(item => item.symbols)).toEqual([names(8), [names(9)[8]!]])
    expect(observed.every(item => item.scan === prepared && item.scan.settingsSnapshot === prepared.settingsSnapshot)).toBe(true)
    expect(result.outcomes).toHaveLength(9)
  })

  it('retries retryable failures and treats insufficient history as resolved', async () => {
    const prepared = scan(2), attempts = new Map<string, number>()
    const result = await runAutomatedScan(async () => prepared, async (receivedScan, symbols) => symbols.map(symbol => {
      attempts.set(symbol, (attempts.get(symbol) ?? 0) + 1)
      if (symbol === 'AUTO0USDT' && attempts.get(symbol) === 1) return { symbol, status: 'FAILED', retryable: true, reason: 'temporary Bybit error' } as const
      if (symbol === 'AUTO1USDT') return { symbol, status: 'INSUFFICIENT_HISTORY', reason: 'insufficient_closed_candles' } as const
      return evaluated(receivedScan, [symbol])[0]!
    }))
    expect(result.status).toBe('COMPLETE')
    expect(attempts.get('AUTO0USDT')).toBe(2)
    expect(result.outcomes.find(outcome => outcome.symbol === 'AUTO1USDT')?.status).toBe('INSUFFICIENT_HISTORY')
  })

  it('returns incomplete instead of reporting success when a batch fails or the deadline expires', async () => {
    const prepared = scan(2)
    const failed = await runAutomatedScan(async () => prepared, async (_receivedScan, symbols) => symbols.map(symbol => ({ symbol, status: 'FAILED', retryable: false, reason: 'bad response' })))
    expect(failed.status).toBe('INCOMPLETE')

    let evaluatedAny = false
    const timedOut = await runAutomatedScan(async () => prepared, async () => { evaluatedAny = true; return [] }, { now: () => 0, deadlineMs: 0 })
    expect(timedOut.status).toBe('INCOMPLETE')
    expect(evaluatedAny).toBe(false)
  })
})

describe('automated endpoint trigger finalization', () => {
  it('releases an incomplete trigger, permits a retry, and never notifies', async () => {
    let notifications = 0
    const harness = endpointHarness({
      evaluate: async (_receivedScan, symbols) => symbols.map(symbol => ({ symbol, status: 'FAILED', retryable: false, reason: 'bad response' })),
      notify: async () => { notifications++ },
    })
    const first = await handleAutomatedScanRequest(harness.dependencies)
    expect(first.statusCode).toBe(503)
    expect(harness.running.size).toBe(0)
    expect(harness.completed.size).toBe(0)
    expect(notifications).toBe(0)
    expect((await handleAutomatedScanRequest(harness.dependencies)).statusCode).toBe(503)
  })

  it('marks a trigger complete only after successful Discord delivery', async () => {
    let notifications = 0
    const harness = endpointHarness({ notify: async () => { notifications++ } })
    const response = await handleAutomatedScanRequest(harness.dependencies)
    expect(response.statusCode).toBe(200)
    expect(notifications).toBe(1)
    expect(harness.running.size).toBe(0)
    expect(harness.completed.size).toBe(1)
    expect((await handleAutomatedScanRequest(harness.dependencies)).statusCode).toBe(409)
  })

  it('releases a complete scan trigger after Discord failure so a retry can deliver it', async () => {
    let failNotification = true
    const harness = endpointHarness({ notify: async () => {
      if (failNotification) throw new Error('Discord unavailable')
    } })
    expect((await handleAutomatedScanRequest(harness.dependencies)).statusCode).toBe(502)
    expect(harness.running.size).toBe(0)
    expect(harness.completed.size).toBe(0)
    failNotification = false
    expect((await handleAutomatedScanRequest(harness.dependencies)).statusCode).toBe(200)
    expect(harness.completed.size).toBe(1)
  })

  it('rejects concurrent requests while the trigger is still running', async () => {
    let resolveNotification: (() => void) | undefined
    let markNotificationStarted: (() => void) | undefined
    const notificationStarted = new Promise<void>(resolve => { markNotificationStarted = resolve })
    const harness = endpointHarness({ notify: async () => {
      markNotificationStarted?.()
      await new Promise<void>(resolve => { resolveNotification = resolve })
    } })
    const first = handleAutomatedScanRequest(harness.dependencies)
    await notificationStarted
    expect((await handleAutomatedScanRequest(harness.dependencies)).statusCode).toBe(409)
    resolveNotification?.()
    expect((await first).statusCode).toBe(200)
  })
})

describe('Discord notifications', () => {
  it('sends complete scans, including empty qualified results, and surfaces webhook failures', async () => {
    const prepared = scan(1)
    const complete = await runAutomatedScan(async () => prepared, async (receivedScan, symbols) => evaluated(receivedScan, symbols))
    const requests: unknown[] = []
    await sendDiscordNotification('https://discord.example/webhook', complete, async (...args) => {
      requests.push(args)
      return { ok: true } as Response
    })
    expect(requests).toHaveLength(1)
    expect(formatDiscordNotification(complete)).toContain('AUTO0USDT')
    await expect(sendDiscordNotification('https://discord.example/webhook', complete, async () => ({ ok: false } as Response))).rejects.toThrow('Discord webhook rejected')

    const empty = await runAutomatedScan(async () => prepared, async (receivedScan, symbols) => symbols.map(symbol => ({ ...evaluated(receivedScan, [symbol])[0]!, result: { ...evaluated(receivedScan, [symbol])[0]!.result, qualified: false } })))
    expect(formatDiscordNotification(empty)).toContain('No qualified signals were found.')
  })

  it('does not notify incomplete scans', async () => {
    const prepared = scan(1)
    const incomplete = await runAutomatedScan(async () => prepared, async (_receivedScan, symbols) => symbols.map(symbol => ({ symbol, status: 'FAILED', retryable: false, reason: 'bad response' })))
    let notified = false
    expect(await notifyCompletedAutomatedScan('https://discord.example/webhook', incomplete, async () => { notified = true })).toBe(false)
    expect(notified).toBe(false)
  })
})
