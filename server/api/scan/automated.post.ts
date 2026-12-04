import { parseSettings } from '../../../shared/scan-contract'
import { evaluateBatch } from '../../utils/scan-execution'
import { prepareServerScan } from '../../utils/scan-preparation'
import { acquireAutomatedTrigger, completeAutomatedTrigger, handleAutomatedScanRequest, notifyCompletedAutomatedScan, releaseAutomatedTrigger } from '../../utils/automated-scan'

export const maxDuration = 300

export default defineEventHandler(async event => {
  const environment = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  const response = await handleAutomatedScanRequest({
    secret: environment.SCAN_CRON_SECRET,
    webhookUrl: environment.DISCORD_WEBHOOK_URL,
    authorization: getRequestHeader(event, 'authorization'),
    now: Date.now,
    getSettings: () => parseSettings({}),
    prepare: prepareServerScan,
    evaluate: (scan, symbols, budgetMs) => evaluateBatch(scan, symbols, undefined, budgetMs),
    notify: notifyCompletedAutomatedScan,
    acquireTrigger: acquireAutomatedTrigger,
    completeTrigger: completeAutomatedTrigger,
    releaseTrigger: releaseAutomatedTrigger,
  })
  setResponseStatus(event, response.statusCode)
  return response.body
})
