import { AUTOMATED_REQUEST_MAX_BYTES, evaluateAutomatedBatch, readAutomatedJsonBody, statusForAutomationError } from '../../../utils/automated-endpoints'
import { isAutomatedRequestAuthorized } from '../../../utils/automated-scan'

export const maxDuration = 300

export default defineEventHandler(async event => {
  const environment = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  if (!isAutomatedRequestAuthorized(getRequestHeader(event, 'authorization'), environment.SCAN_CRON_SECRET)) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized automated scan request.' })
  }
  const contentLength = Number(getRequestHeader(event, 'content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > AUTOMATED_REQUEST_MAX_BYTES) throw createError({ statusCode: 413, statusMessage: 'Batch request is too large.' })
  try {
    return await evaluateAutomatedBatch(await readAutomatedJsonBody(event))
  } catch (error) {
    throw createError({ statusCode: statusForAutomationError(error), statusMessage: error instanceof Error ? error.message : 'Automated batch failed.' })
  }
})
