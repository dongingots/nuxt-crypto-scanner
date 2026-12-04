import { AUTOMATED_REQUEST_MAX_BYTES, handleAutomatedCompletionRequest, readAutomatedJsonBody, statusForAutomationError } from '../../../utils/automated-endpoints'

export const maxDuration = 60

export default defineEventHandler(async event => {
  const contentLength = Number(getRequestHeader(event, 'content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > AUTOMATED_REQUEST_MAX_BYTES) {
    throw createError({ statusCode: 413, statusMessage: 'Completion request is too large.' })
  }
  try {
    return await handleAutomatedCompletionRequest(
      await readAutomatedJsonBody(event),
      getRequestHeader(event, 'authorization'),
      (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {},
    )
  } catch (error) {
    throw createError({ statusCode: statusForAutomationError(error), statusMessage: error instanceof Error ? error.message : 'Automated scan completion failed.' })
  }
})
