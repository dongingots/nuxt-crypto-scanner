import { collectInstrumentPages } from '../../utils/instrument-pagination'
import { fetchBybitPublic } from '../../utils/scan-execution'
import { allowProcessRate } from '../../utils/process-rate-limit'
import { parseSettings, prepareScan, ScanValidationError } from '../../../shared/scan-contract'
import type { InstrumentRecord, TickerRecord } from '../../utils/market-universe'

export const maxDuration = 60

export default defineEventHandler(async event => {
  if (!allowProcessRate('scan-prepare', 6, 60_000)) throw createError({ statusCode: 429, statusMessage: 'Too many scan preparations in this function instance. Please wait and retry.' })
  try {
    const settings = parseSettings(await readBody(event))
    const deadline = Date.now() + 50_000
    const [instruments, tickerResult] = await Promise.all([
      collectInstrumentPages(async cursor => {
        const query: Record<string, string> = { category: 'linear', limit: '1000' }
        if (cursor) query.cursor = cursor
        return fetchBybitPublic<{ list: InstrumentRecord[]; nextPageCursor?: string }>('/v5/market/instruments-info', query, deadline)
      }),
      fetchBybitPublic<{ list: TickerRecord[] }>('/v5/market/tickers', { category: 'linear' }, deadline),
    ])
    if (!Array.isArray(tickerResult.list)) throw new Error('Bybit ticker response is missing its list; market coverage is incomplete.')
    if (Date.now() >= deadline) throw new Error('Market preparation exceeded its time budget; market coverage is incomplete.')
    return prepareScan(instruments, tickerResult.list, settings, Date.now())
  } catch (error) {
    if (error instanceof ScanValidationError) throw createError({ statusCode: error.statusCode, statusMessage: error.message })
    if (error && typeof error === 'object' && 'statusCode' in error) throw error
    throw createError({ statusCode: 502, statusMessage: error instanceof Error ? error.message : 'Unable to prepare the Bybit market universe.' })
  }
})
