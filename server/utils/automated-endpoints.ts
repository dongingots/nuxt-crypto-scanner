import type { H3Event } from 'h3'
import { type PreparedScan, type SymbolOutcome } from '../../app/utils/scan-types'
import { inspectManifestSymbols } from '../../shared/symbol-validation'
import { ScanValidationError, validateBatchSymbols, validatePreparedScan } from '../../shared/scan-contract'
import { evaluateBatch } from './scan-execution'
import { acquireAutomatedNotification, completeAutomatedNotification, getCompletedAutomatedNotification, isAutomatedRequestAuthorized, notifyCompletedAutomatedScan, releaseAutomatedNotification, summarizeAutomatedScan } from './automated-scan'

export const AUTOMATED_REQUEST_MAX_BYTES = 1_500_000

export class AutomatedRequestError extends Error {
  constructor(message: string, readonly statusCode: 400 | 401 | 409 | 413 | 502 | 503 = 400) { super(message); this.name = 'AutomatedRequestError' }
}

export async function readAutomatedJsonBody(event: H3Event): Promise<unknown> {
  const request = event.node.req
  const requestWithBody = request as typeof request & { rawBody?: Uint8Array | string; body?: Uint8Array | string }
  const rawBody = requestWithBody.rawBody
  const body = requestWithBody.body
  const preloaded = rawBody ?? (typeof body === 'string' || body instanceof Uint8Array ? body : undefined)
  const chunks: Uint8Array[] = []
  let size = 0
  const append = (value: Uint8Array | string) => {
    const chunk = typeof value === 'string' ? new TextEncoder().encode(value) : value
    size += chunk.byteLength
    if (size > AUTOMATED_REQUEST_MAX_BYTES) throw new AutomatedRequestError('Automated request body is too large.', 413)
    chunks.push(chunk)
  }

  if (preloaded !== undefined) {
    append(preloaded)
  } else if (event.web?.request?.body) {
    const reader = event.web.request.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        append(value)
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined)
      throw error
    }
  } else if (typeof request[Symbol.asyncIterator] === 'function') {
    for await (const chunk of request) append(chunk as Uint8Array | string)
  }
  if (size === 0) return undefined
  const raw = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    raw.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder().decode(raw))
  } catch {
    throw new AutomatedRequestError('Automated request body must be valid JSON.')
  }
}

export async function evaluateAutomatedBatch(
  input: unknown,
  evaluate: typeof evaluateBatch = evaluateBatch,
) {
  if (!isRecord(input)) throw new AutomatedRequestError('Automated batch request is missing or invalid.')
  const scan = validatePreparedScan(input.scan)
  const symbols = validateBatchSymbols(scan, input.symbols)
  const outcomes = await evaluate(scan, symbols)
  if (outcomes.length !== symbols.length || outcomes.some((outcome, index) => outcome.symbol !== symbols[index])) {
    throw new AutomatedRequestError('Automated batch did not return exact symbol coverage.', 409)
  }
  return { scanId: scan.scanId, manifestHash: scan.manifestHash, asOfMs: scan.asOfMs, outcomes }
}

const INSUFFICIENT_HISTORY_REASONS = new Set([
  'insufficient_closed_candles',
  'missing_or_non_contiguous_candles',
])
const EVALUATION_REASONS = new Set([
  'ema_100_not_above_ema_200',
  'latest_heikin_ashi_not_green',
  'previous_heikin_ashi_not_red_or_doji',
  'heikin_ashi_increase_below_minimum',
  'volume_not_above_sma',
  'insufficient_rsi_history',
  'rsi_above_maximum',
  'insufficient_rsi_sma_history',
  'rsi_not_above_sma',
])
const EVALUATION_NUMBER_FIELDS = [
  'ema100',
  'ema200',
  'haOpen',
  'haClose',
  'haIncreasePercent',
  'previousHaOpen',
  'previousHaClose',
  'volume',
  'volumeSma',
  'rsi14',
  'rsiSma14',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNullableFiniteNumber(value: unknown) {
  return value === null || (typeof value === 'number' && Number.isFinite(value))
}

function validateEvaluatedResult(result: unknown, symbol: string, candidate: PreparedScan['manifest'][number], settings: PreparedScan['settingsSnapshot']) {
  if (!isRecord(result)) throw new AutomatedRequestError('Completion contains an invalid evaluated result.')
  if (
    result.symbol !== symbol
    || result.baseCoin !== candidate.baseCoin
    || result.price !== candidate.price
    || result.turnover !== candidate.turnover
  ) {
    throw new AutomatedRequestError('Completion evaluated result does not match its manifest entry.', 409)
  }
  for (const field of EVALUATION_NUMBER_FIELDS) {
    if (!Object.hasOwn(result, field) || !isNullableFiniteNumber(result[field])) {
      throw new AutomatedRequestError('Completion evaluated result has an invalid ' + field + '.')
    }
  }
  const nullableFields = new Set(['ema100', 'ema200', ...(settings.requirePreviousHeikinAshiRedOrDoji ? [] : ['previousHaOpen', 'previousHaClose'])])
  for (const field of EVALUATION_NUMBER_FIELDS) {
    if (result[field] === null && !nullableFields.has(field)) {
      throw new AutomatedRequestError('Completion evaluated result is missing required ' + field + '.')
    }
  }
  if (settings.emaFilterEnabled && (result.ema100 === null || result.ema200 === null)) {
    throw new AutomatedRequestError('Completion evaluated result is missing required EMA values.')
  }
  if (
    (result.ema100 !== null && (result.ema100 as number) <= 0)
    || (result.ema200 !== null && (result.ema200 as number) <= 0)
    || (result.haOpen as number) <= 0
    || (result.haClose as number) <= 0
    || (settings.requirePreviousHeikinAshiRedOrDoji && ((result.previousHaOpen as number) <= 0 || (result.previousHaClose as number) <= 0))
    || (result.volume as number) < 0
    || (result.volumeSma as number) < 0
    || (result.rsi14 as number) < 0 || (result.rsi14 as number) > 100
    || (result.rsiSma14 as number) < 0 || (result.rsiSma14 as number) > 100
  ) {
    throw new AutomatedRequestError('Completion evaluated result contains an out-of-range indicator value.')
  }
  const expectedHaIncrease = (((result.haClose as number) - (result.haOpen as number)) / (result.haOpen as number)) * 100
  const actualHaIncrease = result.haIncreasePercent as number
  const tolerance = 1e-9 * Math.max(1, Math.abs(expectedHaIncrease), Math.abs(actualHaIncrease))
  if (Math.abs(expectedHaIncrease - actualHaIncrease) > tolerance) {
    throw new AutomatedRequestError('Completion evaluated result has an inconsistent Heikin Ashi increase percentage.')
  }
  const previousDataPresent = result.previousHaOpen !== null && result.previousHaClose !== null
  const previousOpen = result.previousHaOpen as number | null
  const previousClose = result.previousHaClose as number | null
  if (settings.requirePreviousHeikinAshiRedOrDoji && (!previousDataPresent || previousOpen! <= 0 || previousClose! <= 0)) {
    throw new AutomatedRequestError('Completion evaluated result is missing required previous Heikin Ashi values.')
  }
  if (previousDataPresent) {
    if (previousOpen! <= 0 || previousClose! <= 0) throw new AutomatedRequestError('Completion evaluated result contains invalid previous Heikin Ashi values.')
    const expectedPreviousColor = previousClose! < previousOpen! ? 'red' : previousClose === previousOpen ? 'doji' : 'green'
    if (result.previousHaColor !== expectedPreviousColor) {
      throw new AutomatedRequestError('Completion evaluated result has an inconsistent previous Heikin Ashi color.')
    }
  } else if (result.previousHaColor !== null) {
    throw new AutomatedRequestError('Completion evaluated result has a color without previous Heikin Ashi values.')
  }
  if (result.previousHaColor !== null && result.previousHaColor !== 'red' && result.previousHaColor !== 'doji' && result.previousHaColor !== 'green') {
    throw new AutomatedRequestError('Completion evaluated result has an invalid previousHaColor.')
  }
  if (typeof result.qualified !== 'boolean' || !Array.isArray(result.reasons) || result.reasons.some(reason => typeof reason !== 'string' || !EVALUATION_REASONS.has(reason))) {
    throw new AutomatedRequestError('Completion evaluated result has invalid qualification details.')
  }
  const reasons = result.reasons as string[]
  if (new Set(reasons).size !== reasons.length) {
    throw new AutomatedRequestError('Completion evaluated result has inconsistent qualification details.')
  }
  const expectedReasons: string[] = []
  if (settings.emaFilterEnabled && !((result.ema100 as number) > (result.ema200 as number))) expectedReasons.push('ema_100_not_above_ema_200')
  if (!((result.haClose as number) > (result.haOpen as number))) expectedReasons.push('latest_heikin_ashi_not_green')
  if (settings.requirePreviousHeikinAshiRedOrDoji && !(previousClose! <= previousOpen!)) expectedReasons.push('previous_heikin_ashi_not_red_or_doji')
  if (!((result.haIncreasePercent as number) >= settings.minimumHeikinAshiIncrease)) expectedReasons.push('heikin_ashi_increase_below_minimum')
  if (!((result.volume as number) > (result.volumeSma as number))) expectedReasons.push('volume_not_above_sma')
  if ((result.rsi14 as number) > settings.rsiMaximum) expectedReasons.push('rsi_above_maximum')
  if (!((result.rsi14 as number) > (result.rsiSma14 as number))) expectedReasons.push('rsi_not_above_sma')
  if (expectedReasons.length !== reasons.length || expectedReasons.some((reason, index) => reasons[index] !== reason)) {
    throw new AutomatedRequestError('Completion evaluation reasons contradict the indicator values or settings snapshot.')
  }
  if (result.qualified !== (expectedReasons.length === 0)) {
    throw new AutomatedRequestError('Completion qualification contradicts the indicator values or settings snapshot.')
  }
}

export function validateAutomatedCompletion(input: unknown): { scan: PreparedScan; outcomes: SymbolOutcome[] } {
  if (!isRecord(input)) throw new AutomatedRequestError('Automated completion request is missing or invalid.')
  const scan = validatePreparedScan(input.scan)
  let rawOutcomes: unknown = input.outcomes
  if (Array.isArray(input.compactOutcomes) && input.outcomes === undefined) {
    rawOutcomes = input.compactOutcomes.map((compact, index) => {
      const candidate = scan.manifest[index]
      if (!candidate || !Array.isArray(compact)) return compact
      const symbol = candidate.symbol
      if (compact[0] === 1) return { symbol, status: 'INSUFFICIENT_HISTORY', reason: compact[1] }
      if (compact[0] !== 0 || !Array.isArray(compact[1]) || compact[1].length !== EVALUATION_NUMBER_FIELDS.length) return compact
      const [ema100, ema200, haOpen, haClose, haIncreasePercent, previousHaOpen, previousHaClose, volume, volumeSma, rsi14, rsiSma14] = compact[1]
      const color = compact[2] === 0 ? null : compact[2] === 1 ? 'red' : compact[2] === 2 ? 'doji' : compact[2] === 3 ? 'green' : undefined
      return {
        symbol,
        status: 'EVALUATED',
        result: {
          ...candidate,
          ema100, ema200, haOpen, haClose, haIncreasePercent,
          previousHaOpen, previousHaClose, previousHaColor: color,
          volume, volumeSma, rsi14, rsiSma14,
          qualified: compact[3], reasons: compact[4],
        },
      }
    })
  }
  if (!Array.isArray(rawOutcomes) || rawOutcomes.length !== scan.manifest.length) {
    throw new AutomatedRequestError('Completion outcomes do not cover the prepared manifest.', 409)
  }
  if (rawOutcomes.some(outcome => !isRecord(outcome))) {
    throw new AutomatedRequestError('Completion outcomes contain an invalid entry.')
  }
  const issues = inspectManifestSymbols(rawOutcomes.map(outcome => outcome.symbol))
  if (issues.length) {
    throw new AutomatedRequestError(
      'Completion outcomes contain invalid or duplicate symbols.',
      issues.some(issue => issue.reason === 'duplicate') ? 409 : 400,
    )
  }
  const manifestBySymbol = new Map(scan.manifest.map(candidate => [candidate.symbol, candidate]))
  for (const outcome of rawOutcomes) {
    const candidate = manifestBySymbol.get(outcome.symbol as string)
    if (!candidate) throw new AutomatedRequestError('Completion outcomes contain a symbol outside the prepared manifest.', 409)
    if (outcome.status === 'FAILED') throw new AutomatedRequestError('Completion cannot notify while symbols remain unresolved.', 409)
    if (outcome.status === 'INSUFFICIENT_HISTORY') {
      if (typeof outcome.reason !== 'string' || !INSUFFICIENT_HISTORY_REASONS.has(outcome.reason)) {
        throw new AutomatedRequestError('Completion contains an invalid insufficient-history reason.')
      }
      continue
    }
    if (outcome.status === 'EVALUATED') {
      validateEvaluatedResult(outcome.result, outcome.symbol as string, candidate, scan.settingsSnapshot)
      continue
    }
    throw new AutomatedRequestError('Completion contains an invalid outcome status.')
  }
  return { scan, outcomes: rawOutcomes as SymbolOutcome[] }
}

export function statusForAutomationError(error: unknown) {
  if (error instanceof AutomatedRequestError) return error.statusCode
  if (error instanceof ScanValidationError) return error.statusCode
  return 500
}

export async function handleAutomatedCompletionRequest(
  input: unknown,
  authorization: string | undefined,
  environment: Record<string, string | undefined>,
  notify: typeof notifyCompletedAutomatedScan = notifyCompletedAutomatedScan,
) {
  if (!isAutomatedRequestAuthorized(authorization, environment.SCAN_CRON_SECRET)) {
    throw new AutomatedRequestError('Unauthorized automated scan request.', 401)
  }
  const completed = validateAutomatedCompletion(input)
  const cached = getCompletedAutomatedNotification(completed.scan.scanId)
  if (cached) return cached
  if (!acquireAutomatedNotification(completed.scan.scanId)) {
    throw new AutomatedRequestError('Automated completion is already delivering this scan notification.', 409)
  }
  const release = () => releaseAutomatedNotification(completed.scan.scanId)
  if (!environment.DISCORD_WEBHOOK_URL) {
    release()
    throw new AutomatedRequestError('Automated scan notifications are not configured.', 503)
  }
  const { scan, outcomes } = completed
  const result = { status: 'COMPLETE' as const, scan, outcomes, startedAt: Date.parse(scan.preparedAt) || Date.now(), completedAt: Date.now() }
  try {
    await notify(environment.DISCORD_WEBHOOK_URL, result)
    const response = { status: result.status, scanId: scan.scanId, ...summarizeAutomatedScan(result) }
    completeAutomatedNotification(scan.scanId, response)
    return response
  } catch {
    release()
    throw new AutomatedRequestError('Discord notification failed or its response was lost; retry may deliver a duplicate notification.', 502)
  }
}
