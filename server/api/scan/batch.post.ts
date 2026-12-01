import { evaluateBatch } from '../../utils/scan-execution'
import { acquireProcessLock, allowProcessRate, releaseProcessLock } from '../../utils/process-rate-limit'
import { makeMissingOutcomes, validateBatchSymbols, validatePreparedScan, ScanValidationError } from '../../../shared/scan-contract'

export const maxDuration = 300

export default defineEventHandler(async event => {
  const contentLength = Number(getRequestHeader(event, 'content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > 1_500_000) throw createError({ statusCode: 413, statusMessage: 'Batch request is too large.' })
  let lockKey: string | undefined
  let lockAcquired = false
  try {
    const body = await readBody<{ scan?: unknown; symbols?: unknown }>(event)
    const scan = validatePreparedScan(body?.scan)
    const symbols = validateBatchSymbols(scan, body?.symbols)
    lockKey = `scan:${scan.scanId}`
    if (!allowProcessRate(lockKey, 60, 60_000)) throw createError({ statusCode: 429, statusMessage: 'Batch request rate limit reached. Wait before retrying unresolved symbols.' })
    if (!acquireProcessLock(lockKey)) throw createError({ statusCode: 409, statusMessage: 'A batch for this scan is already running in this function instance.' })
    lockAcquired = true
    const outcomes = await evaluateBatch(scan, symbols)
    if (outcomes.length !== symbols.length || outcomes.some((outcome, index) => outcome.symbol !== symbols[index])) {
      return {
        scanId: scan.scanId, manifestHash: scan.manifestHash, asOfMs: scan.asOfMs,
        outcomes: makeMissingOutcomes(symbols, 'Batch response failed exact symbol coverage validation.'),
      }
    }
    return { scanId: scan.scanId, manifestHash: scan.manifestHash, asOfMs: scan.asOfMs, outcomes }
  } catch (error) {
    if (error instanceof ScanValidationError) throw createError({ statusCode: error.statusCode, statusMessage: error.message })
    if (error && typeof error === 'object' && 'statusCode' in error) throw error
    throw createError({ statusCode: 500, statusMessage: error instanceof Error ? error.message : 'Batch processing failed.' })
  } finally {
    if (lockKey && lockAcquired) releaseProcessLock(lockKey)
  }
})
