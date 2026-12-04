import { allowProcessRate } from '../../utils/process-rate-limit'
import { parseSettings, ScanValidationError } from '../../../shared/scan-contract'
import { prepareServerScan } from '../../utils/scan-preparation'

export const maxDuration = 60

export default defineEventHandler(async event => {
  if (!allowProcessRate('scan-prepare', 6, 60_000)) throw createError({ statusCode: 429, statusMessage: 'Too many scan preparations in this function instance. Please wait and retry.' })
  try {
    const settings = parseSettings(await readBody(event))
    const deadline = Date.now() + 50_000
    return await prepareServerScan(settings, deadline)
  } catch (error) {
    if (error instanceof ScanValidationError) throw createError({ statusCode: error.statusCode, statusMessage: error.message })
    if (error && typeof error === 'object' && 'statusCode' in error) throw error
    throw createError({ statusCode: 502, statusMessage: error instanceof Error ? error.message : 'Unable to prepare the Bybit market universe.' })
  }
})
