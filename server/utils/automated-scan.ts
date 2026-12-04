import { BATCH_SIZE, type PreparedScan, type SymbolOutcome } from '../../app/utils/scan-types'
import { acquireProcessLock, releaseProcessLock } from './process-rate-limit'
import type { Settings } from './indicators'

const completedTriggers = new Map<string, number>()
const completedNotifications = new Map<string, { completedAt: number; response: Record<string, unknown> }>()

export function acquireAutomatedTrigger(key: string, nowMs = Date.now(), retentionMs = 14_400_000) {
  for (const [storedKey, completedAt] of completedTriggers) if (nowMs - completedAt >= retentionMs) completedTriggers.delete(storedKey)
  return !completedTriggers.has(key) && acquireProcessLock(key)
}

export function completeAutomatedTrigger(key: string, nowMs = Date.now()) {
  completedTriggers.set(key, nowMs)
  releaseProcessLock(key)
}

export function releaseAutomatedTrigger(key: string) { releaseProcessLock(key) }

export function getCompletedAutomatedNotification(scanId: string, nowMs = Date.now(), retentionMs = 86_400_000) {
  for (const [storedScanId, completed] of completedNotifications) {
    if (nowMs - completed.completedAt >= retentionMs) completedNotifications.delete(storedScanId)
  }
  return completedNotifications.get(scanId)?.response
}

export function acquireAutomatedNotification(scanId: string) {
  return acquireProcessLock(`automated-notification:${scanId}`)
}

export function completeAutomatedNotification(scanId: string, response: Record<string, unknown>, nowMs = Date.now()) {
  completedNotifications.set(scanId, { completedAt: nowMs, response })
  releaseProcessLock(`automated-notification:${scanId}`)
}

export function releaseAutomatedNotification(scanId: string) {
  releaseProcessLock(`automated-notification:${scanId}`)
}

export interface AutomatedScanResult {
  status: 'COMPLETE' | 'INCOMPLETE'
  scan: PreparedScan
  outcomes: SymbolOutcome[]
  startedAt: number
  completedAt: number
  reason?: string
}

export type AutomatedPrepare = () => Promise<PreparedScan>
export type AutomatedEvaluate = (scan: PreparedScan, symbols: string[], budgetMs: number) => Promise<SymbolOutcome[]>

export interface AutomatedEndpointDependencies {
  secret: string | undefined
  webhookUrl: string | undefined
  authorization: string | undefined
  now: () => number
  getSettings: () => Settings
  prepare: (settings: Settings, deadlineMs: number) => Promise<PreparedScan>
  evaluate: AutomatedEvaluate
  notify: (webhookUrl: string, result: AutomatedScanResult) => Promise<unknown>
  acquireTrigger: (key: string, nowMs: number) => boolean
  completeTrigger: (key: string, nowMs: number) => void
  releaseTrigger: (key: string) => void
}

export interface AutomatedEndpointResponse {
  statusCode: 200 | 401 | 409 | 502 | 503
  body: Record<string, unknown>
}

export function isAutomatedRequestAuthorized(authorization: string | undefined, secret: string | undefined) {
  if (!secret || !authorization?.startsWith('Bearer ')) return false
  const token = authorization.slice('Bearer '.length)
  const length = Math.max(secret.length, token.length)
  let difference = secret.length ^ token.length
  for (let index = 0; index < length; index++) difference |= (secret.charCodeAt(index) || 0) ^ (token.charCodeAt(index) || 0)
  return difference === 0
}

function failed(symbol: string, reason: string): Extract<SymbolOutcome, { status: 'FAILED' }> {
  return { symbol, status: 'FAILED', retryable: true, reason }
}

function normalizeBatchOutcomes(symbols: string[], outcomes: SymbolOutcome[]) {
  const bySymbol = new Map<string, SymbolOutcome>()
  for (const outcome of outcomes) {
    if (symbols.includes(outcome.symbol) && !bySymbol.has(outcome.symbol)) bySymbol.set(outcome.symbol, outcome)
  }
  return symbols.map(symbol => bySymbol.get(symbol) ?? failed(symbol, 'Automated batch omitted this symbol.'))
}

export async function runAutomatedScan(
  prepare: AutomatedPrepare,
  evaluate: AutomatedEvaluate,
  options: { now?: () => number; deadlineMs?: number; maximumRetries?: number } = {},
): Promise<AutomatedScanResult> {
  const now = options.now ?? Date.now
  const startedAt = now(), deadlineMs = options.deadlineMs ?? startedAt + 270_000
  const maximumRetries = options.maximumRetries ?? 1
  const scan = await prepare()
  const symbols = scan.manifest.map(item => item.symbol)
  const bySymbol = new Map<string, SymbolOutcome>()
  let reason: string | undefined

  for (let offset = 0; offset < symbols.length; offset += BATCH_SIZE) {
    const batch = symbols.slice(offset, offset + BATCH_SIZE)
    if (now() >= deadlineMs) {
      reason = 'Automated scan time budget reached before all batches finished.'
      for (const symbol of batch) bySymbol.set(symbol, failed(symbol, reason))
      continue
    }
    let pending = batch
    for (let attempt = 0; pending.length && attempt <= maximumRetries; attempt++) {
      const remainingMs = deadlineMs - now()
      if (remainingMs <= 0) {
        reason = 'Automated scan time budget reached before all batches finished.'
        for (const symbol of pending) bySymbol.set(symbol, failed(symbol, reason))
        break
      }
      const outcomes = normalizeBatchOutcomes(pending, await evaluate(scan, pending, remainingMs))
      for (const outcome of outcomes) bySymbol.set(outcome.symbol, outcome)
      pending = outcomes.filter((outcome): outcome is Extract<SymbolOutcome, { status: 'FAILED' }> => outcome.status === 'FAILED' && outcome.retryable).map(outcome => outcome.symbol)
    }
  }

  const outcomes = symbols.map(symbol => bySymbol.get(symbol) ?? failed(symbol, 'Automated scan did not evaluate this symbol.'))
  const incomplete = outcomes.some(outcome => outcome.status === 'FAILED')
  return { status: incomplete ? 'INCOMPLETE' : 'COMPLETE', scan, outcomes, startedAt, completedAt: now(), ...(reason ? { reason } : {}) }
}

export function summarizeAutomatedScan(result: AutomatedScanResult) {
  const evaluated = result.outcomes.filter((outcome): outcome is Extract<SymbolOutcome, { status: 'EVALUATED' }> => outcome.status === 'EVALUATED')
  return {
    evaluated: evaluated.length,
    insufficientHistory: result.outcomes.filter(outcome => outcome.status === 'INSUFFICIENT_HISTORY').length,
    failed: result.outcomes.filter(outcome => outcome.status === 'FAILED').length,
    qualified: evaluated.filter(outcome => outcome.result.qualified),
  }
}

export function formatDiscordNotification(result: AutomatedScanResult) {
  const summary = summarizeAutomatedScan(result)
  const timestamp = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Manila' }).format(new Date(result.completedAt))
  const qualified = summary.qualified.length
    ? summary.qualified.slice(0, 20).map(outcome => `• ${outcome.symbol}: HA +${outcome.result.haIncreasePercent?.toFixed(2) ?? '—'}%, RSI ${outcome.result.rsi14?.toFixed(2) ?? '—'}`).join('\n')
    : 'No qualified signals were found.'
  const overflow = summary.qualified.length > 20 ? `\n… plus ${summary.qualified.length - 20} more.` : ''
  return `**Bybit 4H scan: ${result.status}**\nPHT: ${timestamp}\nEvaluated: ${summary.evaluated} | Insufficient history: ${summary.insufficientHistory} | Failed: ${summary.failed} | Qualified: ${summary.qualified.length}\n${qualified}${overflow}`
}

export async function sendDiscordNotification(webhookUrl: string, result: AutomatedScanResult, request: typeof fetch = fetch) {
  const response = await request(webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: formatDiscordNotification(result) }) })
  if (!response.ok) throw new Error('Discord webhook rejected the scan notification.')
}

export async function notifyCompletedAutomatedScan(webhookUrl: string, result: AutomatedScanResult, send = sendDiscordNotification) {
  if (result.status !== 'COMPLETE') return false
  await send(webhookUrl, result)
  return true
}

export async function handleAutomatedScanRequest(dependencies: AutomatedEndpointDependencies): Promise<AutomatedEndpointResponse> {
  if (!dependencies.secret) return { statusCode: 503, body: { status: 'UNCONFIGURED', reason: 'Automated scan is not configured.' } }
  if (!isAutomatedRequestAuthorized(dependencies.authorization, dependencies.secret)) return { statusCode: 401, body: { status: 'UNAUTHORIZED', reason: 'Unauthorized automated scan request.' } }
  if (!dependencies.webhookUrl) return { statusCode: 503, body: { status: 'UNCONFIGURED', reason: 'Automated scan notifications are not configured.' } }

  const startedAt = dependencies.now(), triggerKey = `automated-scan:${Math.floor(startedAt / 14_400_000)}`
  if (!dependencies.acquireTrigger(triggerKey, startedAt)) return { statusCode: 409, body: { status: 'DUPLICATE', reason: 'This automated scan trigger is already running or completed.' } }
  let released = false
  const release = () => {
    if (!released) { dependencies.releaseTrigger(triggerKey); released = true }
  }
  try {
    const deadlineMs = startedAt + 270_000
    const settings = dependencies.getSettings()
    const result = await runAutomatedScan(() => dependencies.prepare(settings, deadlineMs), dependencies.evaluate, { now: dependencies.now, deadlineMs })
    const summary = summarizeAutomatedScan(result)
    if (result.status !== 'COMPLETE') {
      release()
      return { statusCode: 503, body: { status: result.status, reason: result.reason ?? 'One or more symbols failed evaluation.', scanId: result.scan.scanId, ...summary } }
    }
    try {
      await dependencies.notify(dependencies.webhookUrl, result)
    } catch {
      release()
      return { statusCode: 502, body: { status: 'NOTIFICATION_FAILED', reason: 'Discord webhook rejected the scan notification.', scanId: result.scan.scanId, ...summary } }
    }
    dependencies.completeTrigger(triggerKey, dependencies.now())
    released = true
    return { statusCode: 200, body: { status: result.status, scanId: result.scan.scanId, ...summary } }
  } catch {
    release()
    return { statusCode: 502, body: { status: 'FAILED', reason: 'Automated scan failed.' } }
  }
}
