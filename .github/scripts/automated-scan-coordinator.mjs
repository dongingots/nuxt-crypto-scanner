const DEFAULT_TIMEOUT_MS = 330_000
const DEFAULT_MAXIMUM_RETRIES = 1
const BATCH_SIZE = 8

export class CoordinatorRequestError extends Error {
  constructor(message, { retryable = false, status } = {}) {
    super(message)
    this.name = 'CoordinatorRequestError'
    this.retryable = retryable
    this.status = status
  }
}

export class CoordinatorIncompleteError extends Error {
  constructor(resolved, unresolvedSymbols) {
    super('Automated scan has unresolved symbols.')
    this.name = 'CoordinatorIncompleteError'
    this.resolved = resolved
    this.unresolvedSymbols = unresolvedSymbols
  }
}

export function isRetryableHttpStatus(status) {
  return status === 408
    || status === 429
    || status === 500
    || status === 502
    || status === 503
    || status === 504
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function validatedPreparedScan(response) {
  if (
    !isRecord(response)
    || typeof response.scanId !== 'string'
    || typeof response.manifestHash !== 'string'
    || !Number.isSafeInteger(response.asOfMs)
    || !Array.isArray(response.manifest)
  ) {
    throw new CoordinatorRequestError('Automated preparation response did not contain a valid immutable scan.')
  }

  const symbols = response.manifest.map(item => isRecord(item) ? item.symbol : undefined)
  if (
    symbols.some(symbol => typeof symbol !== 'string')
    || new Set(symbols).size !== symbols.length
  ) {
    throw new CoordinatorRequestError('Automated preparation manifest contains invalid or duplicate symbols.')
  }

  return { scan: response, symbols }
}

function validateBatchReply(reply, scan, requestedSymbols) {
  if (
    !isRecord(reply)
    || reply.scanId !== scan.scanId
    || reply.manifestHash !== scan.manifestHash
    || reply.asOfMs !== scan.asOfMs
    || !Array.isArray(reply.outcomes)
  ) {
    throw new CoordinatorRequestError('Automated batch response did not match the prepared scan.')
  }

  const returned = new Map()
  for (const outcome of reply.outcomes) {
    if (!isRecord(outcome) || typeof outcome.symbol !== 'string' || returned.has(outcome.symbol)) {
      throw new CoordinatorRequestError('Automated batch response contained invalid or duplicate outcomes.')
    }
    if (
      (outcome.status === 'EVALUATED' && (!isRecord(outcome.result) || outcome.result.symbol !== outcome.symbol))
      || (outcome.status === 'INSUFFICIENT_HISTORY' && (typeof outcome.reason !== 'string' || !outcome.reason))
      || (outcome.status === 'FAILED' && (typeof outcome.reason !== 'string' || !outcome.reason || typeof outcome.retryable !== 'boolean'))
      || !['EVALUATED', 'INSUFFICIENT_HISTORY', 'FAILED'].includes(outcome.status)
    ) {
      throw new CoordinatorRequestError('Automated batch response contained a malformed outcome.')
    }
    returned.set(outcome.symbol, outcome)
  }

  if (
    returned.size !== requestedSymbols.length
    || requestedSymbols.some(symbol => !returned.has(symbol))
  ) {
    throw new CoordinatorRequestError('Automated batch response did not provide exact requested coverage.')
  }

  return requestedSymbols.map(symbol => returned.get(symbol))
}

function compactOutcome(outcome) {
  if (outcome.status === 'INSUFFICIENT_HISTORY') return [1, outcome.reason]
  const result = outcome.result
  return [
    0,
    [
      result.ema100, result.ema200, result.haOpen, result.haClose, result.haIncreasePercent,
      result.previousHaOpen, result.previousHaClose, result.volume, result.volumeSma,
      result.rsi14, result.rsiSma14,
    ],
    result.previousHaColor === null ? 0 : result.previousHaColor === 'red' ? 1 : result.previousHaColor === 'doji' ? 2 : 3,
    result.qualified,
    result.reasons,
  ]
}

function createRequest(baseUrl, secret, fetchImpl, timeoutMs) {
  return async (path, body) => {
    let response
    try {
      response = await fetchImpl(baseUrl + path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + secret,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      throw new CoordinatorRequestError('Automated endpoint request failed before a response was received.', { retryable: true })
    }

    if (!response || !Number.isInteger(response.status) || typeof response.ok !== 'boolean') {
      throw new CoordinatorRequestError('Automated endpoint returned an invalid HTTP response.')
    }
    if (!response.ok) {
      throw new CoordinatorRequestError(
        'Automated endpoint ' + path + ' returned HTTP ' + response.status + '.',
        { retryable: isRetryableHttpStatus(response.status), status: response.status },
      )
    }

    try {
      const payload = await response.json()
      if (!isRecord(payload)) throw new Error('not an object')
      return payload
    } catch {
      throw new CoordinatorRequestError('Automated endpoint ' + path + ' returned malformed JSON.')
    }
  }
}

export async function runAutomatedCoordinator({
  baseUrl: configuredBaseUrl,
  secret,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maximumRetries = DEFAULT_MAXIMUM_RETRIES,
  logger = console,
} = {}) {
  const baseUrl = typeof configuredBaseUrl === 'string' && configuredBaseUrl.endsWith('/')
    ? configuredBaseUrl.slice(0, -1)
    : configuredBaseUrl
  if (!baseUrl || typeof secret !== 'string' || !secret) {
    throw new CoordinatorRequestError('Automated scan coordinator is not configured.')
  }
  if (!Number.isSafeInteger(maximumRetries) || maximumRetries < 0) {
    throw new CoordinatorRequestError('Automated scan coordinator retry configuration is invalid.')
  }

  const request = createRequest(baseUrl, secret, fetchImpl, timeoutMs)
  const { scan, symbols } = validatedPreparedScan(await request('/api/scan/automated/prepare'))
  const resolved = new Map()

  for (let offset = 0; offset < symbols.length; offset += BATCH_SIZE) {
    let pending = symbols.slice(offset, offset + BATCH_SIZE)

    for (let attempt = 0; pending.length > 0 && attempt <= maximumRetries; attempt += 1) {
      let outcomes
      try {
        outcomes = validateBatchReply(
          await request('/api/scan/automated/batch', { scan, symbols: pending }),
          scan,
          pending,
        )
      } catch (error) {
        const retryable = error instanceof CoordinatorRequestError && error.retryable
        outcomes = pending.map(symbol => ({
          symbol,
          status: 'FAILED',
          reason: 'Automated batch request failed.',
          retryable,
        }))
      }

      const retry = []
      for (const outcome of outcomes) {
        if (outcome.status === 'EVALUATED' || outcome.status === 'INSUFFICIENT_HISTORY') {
          if (!resolved.has(outcome.symbol)) resolved.set(outcome.symbol, outcome)
        } else if (!resolved.has(outcome.symbol) && outcome.retryable && attempt < maximumRetries) {
          retry.push(outcome.symbol)
        }
      }
      pending = retry
    }
  }

  const unresolvedSymbols = symbols.filter(symbol => !resolved.has(symbol))
  if (unresolvedSymbols.length > 0) {
    throw new CoordinatorIncompleteError(resolved.size, unresolvedSymbols)
  }

  const completion = await request('/api/scan/automated/complete', {
    scan,
    compactOutcomes: symbols.map(symbol => compactOutcome(resolved.get(symbol))),
  })
  if (completion.status !== 'COMPLETE' || completion.scanId !== scan.scanId) {
    throw new CoordinatorRequestError('Automated completion did not return COMPLETE for the prepared scan.')
  }

  const summary = {
    status: completion.status,
    scanId: completion.scanId,
    evaluated: completion.evaluated,
    insufficientHistory: completion.insufficientHistory,
    failed: completion.failed,
    qualified: Array.isArray(completion.qualified)
      ? completion.qualified.length
      : completion.qualified,
  }
  logger.log(JSON.stringify(summary))
  return { scan, outcomes: symbols.map(symbol => resolved.get(symbol)), completion, summary }
}

if (process.argv[1]?.endsWith('automated-scan-coordinator.mjs')) {
  try {
    await runAutomatedCoordinator({
      baseUrl: process.env.VERCEL_SCAN_URL,
      secret: process.env.SCAN_CRON_SECRET,
    })
  } catch (error) {
    const diagnostic = error instanceof CoordinatorIncompleteError
      ? { status: 'INCOMPLETE', resolved: error.resolved, failed: error.unresolvedSymbols.length, unresolvedSymbols: error.unresolvedSymbols.slice(0, 50) }
      : { status: 'FAILED', reason: error instanceof Error ? error.message : 'Automated coordinator failed.' }
    console.error(JSON.stringify(diagnostic))
    process.exitCode = 1
  }
}
