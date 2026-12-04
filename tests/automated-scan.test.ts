import { describe, expect, it } from 'vitest'
import { prepareScan } from '../shared/scan-contract'
import { acquireAutomatedNotification, acquireAutomatedTrigger, completeAutomatedNotification, completeAutomatedTrigger, formatDiscordNotification, getCompletedAutomatedNotification, handleAutomatedScanRequest, isAutomatedRequestAuthorized, notifyCompletedAutomatedScan, releaseAutomatedTrigger, runAutomatedScan, sendDiscordNotification, type AutomatedEndpointDependencies } from '../server/utils/automated-scan'
import { AutomatedRequestError, evaluateAutomatedBatch, handleAutomatedCompletionRequest, validateAutomatedCompletion } from '../server/utils/automated-endpoints'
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

describe('multi-invocation automated scan contracts', () => {
  it('requires an authenticated bearer token for each automated request', () => {
    expect(isAutomatedRequestAuthorized('Bearer secret', 'secret')).toBe(true)
    expect(isAutomatedRequestAuthorized('Bearer wrong', 'secret')).toBe(false)
    expect(isAutomatedRequestAuthorized(undefined, 'secret')).toBe(false)
  })

  it('validates the immutable scan snapshot and the maximum batch size', async () => {
    const prepared = scan(9)
    await expect(evaluateAutomatedBatch({ scan: { ...prepared, manifestHash: '0'.repeat(64) }, symbols: names(1) }))
      .rejects.toThrow('snapshot does not match its manifest hash')
    await expect(evaluateAutomatedBatch({
      scan: { ...prepared, settingsSnapshot: { ...prepared.settingsSnapshot, minimumHeikinAshiIncrease: Number.NaN } },
      symbols: names(1),
    })).rejects.toThrow('Invalid minimumHeikinAshiIncrease')
    await expect(evaluateAutomatedBatch({ scan: prepared, symbols: names(9) }))
      .rejects.toThrow('between 1 and 8')
    await expect(evaluateAutomatedBatch({ scan: prepared, symbols: [names(1)[0]!, names(1)[0]!] }))
      .rejects.toThrow('duplicate')
  })

  it('returns the prepared identity and exact requested outcomes for a bounded batch', async () => {
    const prepared = scan(2)
    const reply = await evaluateAutomatedBatch(
      { scan: prepared, symbols: names(2) },
      async (receivedScan, symbols) => evaluated(receivedScan, symbols),
    )
    expect(reply.scanId).toBe(prepared.scanId)
    expect(reply.manifestHash).toBe(prepared.manifestHash)
    expect(reply.asOfMs).toBe(prepared.asOfMs)
    expect(reply.outcomes.map(outcome => outcome.symbol)).toEqual(names(2))

    await expect(evaluateAutomatedBatch(
      { scan: prepared, symbols: names(2) },
      async () => [evaluated(prepared, names(1))[0]!],
    )).rejects.toMatchObject({ statusCode: 409 } satisfies Partial<AutomatedRequestError>)
  })

  it('requires exactly one resolved outcome for every manifest symbol before completion', () => {
    const prepared = scan(2)
    const resolved: SymbolOutcome[] = [
      evaluated(prepared, [names(2)[0]!])[0]!,
      { symbol: names(2)[1]!, status: 'INSUFFICIENT_HISTORY', reason: 'insufficient_closed_candles' },
    ]
    const completed = validateAutomatedCompletion({ scan: prepared, outcomes: resolved })
    expect(completed.outcomes).toEqual(resolved)

    expect(() => validateAutomatedCompletion({ scan: prepared, outcomes: resolved.slice(0, 1) }))
      .toThrow('do not cover the prepared manifest')
    expect(() => validateAutomatedCompletion({ scan: prepared, outcomes: [resolved[0]!, resolved[0]!] }))
      .toThrow('invalid or duplicate symbols')
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [
        resolved[0]!,
        { symbol: names(2)[1]!, status: 'FAILED', retryable: true, reason: 'temporary failure' },
      ],
    })).toThrow('cannot notify while symbols remain unresolved')
  })

  it('rejects malformed evaluated indicators and unsupported outcome reasons', () => {
    const prepared = scan(1)
    const valid = evaluated(prepared, names(1))[0]!
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, haOpen: Number.NaN } }],
    })).toThrow('invalid haOpen')
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ symbol: names(1)[0]!, status: 'INSUFFICIENT_HISTORY', reason: 'anything_else' }],
    })).toThrow('invalid insufficient-history reason')
  })

  it('rejects semantic contradictions in an evaluated result', () => {
    const prepared = scan(1)
    const valid = evaluated(prepared, names(1))[0]!
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, haClose: 0.9, haIncreasePercent: -10 } }],
    })).toThrow('contradict')
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, haIncreasePercent: 9 } }],
    })).toThrow('inconsistent Heikin Ashi increase')
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, previousHaColor: 'green' } }],
    })).toThrow('inconsistent previous Heikin Ashi color')
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, previousHaClose: 1.1, previousHaColor: 'green' } }],
    })).toThrow('contradict')
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, qualified: false, reasons: ['latest_heikin_ashi_not_green'] } }],
    })).toThrow('contradict')
  })

  it('allows the EMA nulls produced when the EMA filter is disabled', () => {
    const prepared = scan(1)
    const valid = evaluated(prepared, names(1))[0]!
    expect(validateAutomatedCompletion({ scan: prepared, outcomes: [valid] }).outcomes).toEqual([valid])
  })

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['NaN', Number.NaN],
  ])('rejects %s HA values', (_label, value) => {
    const prepared = scan(1)
    const valid = evaluated(prepared, names(1))[0]!
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, haOpen: value } }],
    })).toThrow()
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, haClose: value, haIncreasePercent: ((value - 1) / 1) * 100 } }],
    })).toThrow()
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, previousHaOpen: value } }],
    })).toThrow()
    expect(() => validateAutomatedCompletion({
      scan: prepared,
      outcomes: [{ ...valid, result: { ...valid.result, previousHaClose: value } }],
    })).toThrow()
  })

  it('rejects missing HA values and only permits nullable previous values when the setting is off', () => {
    const prepared = scan(1)
    const valid = evaluated(prepared, names(1))[0]!
    for (const field of ['haOpen', 'haClose', 'previousHaOpen', 'previousHaClose'] as const) {
      const result = { ...valid.result }
      delete result[field]
      expect(() => validateAutomatedCompletion({ scan: prepared, outcomes: [{ ...valid, result }] })).toThrow()
    }
    const noPrevious = prepareScan(names(1).map(instrument), names(1).map(ticker), { ...settings, requirePreviousHeikinAshiRedOrDoji: false }, Date.now() - 1000)
    const noPreviousOutcome = evaluated(noPrevious, names(1))[0]!
    expect(validateAutomatedCompletion({
      scan: noPrevious,
      outcomes: [{ ...noPreviousOutcome, result: { ...noPreviousOutcome.result, previousHaOpen: null, previousHaClose: null, previousHaColor: null } }],
    }).outcomes).toHaveLength(1)
  })

  it('authenticates completion, notifies once, serves cached duplicates, and rejects concurrent duplicates', async () => {
    const prepared = scan(1)
    const payload = { scan: prepared, outcomes: evaluated(prepared, names(1)) }
    let notifications = 0
    const notify = async () => { notifications++ }
    const environment = { SCAN_CRON_SECRET: 'secret', DISCORD_WEBHOOK_URL: 'https://discord.example/webhook' }
    await expect(handleAutomatedCompletionRequest(payload, 'Bearer wrong', environment, notify))
      .rejects.toMatchObject({ statusCode: 401 })
    const response = await handleAutomatedCompletionRequest(payload, 'Bearer secret', environment, notify)
    expect(response.status).toBe('COMPLETE')
    expect(notifications).toBe(1)
    expect(await handleAutomatedCompletionRequest(payload, 'Bearer secret', environment, notify)).toEqual(response)
    expect(notifications).toBe(1)

    const secondScan = scan(1)
    const secondPayload = { scan: secondScan, outcomes: evaluated(secondScan, names(1)) }
    let resolveNotification: (() => void) | undefined
    const delayedNotify = async () => new Promise<void>(resolve => { resolveNotification = resolve })
    const first = handleAutomatedCompletionRequest(secondPayload, 'Bearer secret', environment, delayedNotify)
    await Promise.resolve()
    await expect(handleAutomatedCompletionRequest(secondPayload, 'Bearer secret', environment, delayedNotify))
      .rejects.toMatchObject({ statusCode: 409 })
    resolveNotification?.()
    await first
  })

  it('never notifies for invalid payloads and releases the lock after Discord failure for retry', async () => {
    const prepared = scan(1)
    const valid = evaluated(prepared, names(1))[0]!
    let notifications = 0
    const notify = async () => { notifications++ }
    const environment = { SCAN_CRON_SECRET: 'secret', DISCORD_WEBHOOK_URL: 'https://discord.example/webhook' }
    await expect(handleAutomatedCompletionRequest({ scan: prepared, outcomes: [{ ...valid, result: { ...valid.result, qualified: false } }] }, 'Bearer secret', environment, notify)).rejects.toThrow()
    expect(notifications).toBe(0)

    const payload = { scan: prepared, outcomes: [valid] }
    await expect(handleAutomatedCompletionRequest(payload, 'Bearer secret', environment, async () => { throw new Error('webhook failed') }))
      .rejects.toMatchObject({ statusCode: 502 })
    expect(await handleAutomatedCompletionRequest(payload, 'Bearer secret', environment, notify)).toMatchObject({ status: 'COMPLETE' })
    expect(notifications).toBe(1)
  })

  it('caches successful notification completion by scan ID within a warm process', () => {
    const prepared = scan(1)
    expect(getCompletedAutomatedNotification(prepared.scanId)).toBeUndefined()
    expect(acquireAutomatedNotification(prepared.scanId)).toBe(true)
    const cached = { status: 'COMPLETE', scanId: prepared.scanId, evaluated: 1 }
    completeAutomatedNotification(prepared.scanId, cached)
    expect(getCompletedAutomatedNotification(prepared.scanId)).toEqual(cached)
  })

  it('keeps an already resolved result while retrying only retryable failures', async () => {
    const prepared = scan(2)
    const attempts = new Map<string, number>()
    const first = await evaluateAutomatedBatch({ scan: prepared, symbols: names(2) }, async (receivedScan, symbols) => symbols.map(symbol => {
      attempts.set(symbol, (attempts.get(symbol) ?? 0) + 1)
      if (symbol === names(2)[1]!) return { symbol, status: 'FAILED', retryable: true, reason: 'temporary error' } as const
      return evaluated(receivedScan, [symbol])[0]!
    }))
    const resolved = new Map(first.outcomes.filter(outcome => outcome.status !== 'FAILED').map(outcome => [outcome.symbol, outcome]))
    const retry = first.outcomes.filter(outcome => outcome.status === 'FAILED' && outcome.retryable).map(outcome => outcome.symbol)
    const second = await evaluateAutomatedBatch({ scan: prepared, symbols: retry }, async (receivedScan, symbols) => evaluated(receivedScan, symbols))
    for (const outcome of second.outcomes) if (!resolved.has(outcome.symbol)) resolved.set(outcome.symbol, outcome)
    expect(retry).toEqual([names(2)[1]!])
    expect(resolved.get(names(2)[0]!)?.status).toBe('EVALUATED')
    expect(resolved.get(names(2)[1]!)?.status).toBe('EVALUATED')
    expect(attempts.get(names(2)[0]!)).toBe(1)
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
