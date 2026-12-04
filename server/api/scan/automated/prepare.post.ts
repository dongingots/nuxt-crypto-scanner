import { parseSettings } from '../../../../shared/scan-contract'
import { isAutomatedRequestAuthorized } from '../../../utils/automated-scan'
import { prepareServerScan } from '../../../utils/scan-preparation'

export const maxDuration = 60

export default defineEventHandler(async event => {
  const environment = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  if (!isAutomatedRequestAuthorized(getRequestHeader(event, 'authorization'), environment.SCAN_CRON_SECRET)) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized automated scan request.' })
  }
  try {
    return await prepareServerScan(parseSettings({}), Date.now() + 50_000)
  } catch (error) {
    throw createError({ statusCode: 502, statusMessage: error instanceof Error ? error.message : 'Unable to prepare automated scan.' })
  }
})
