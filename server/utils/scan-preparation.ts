import { collectInstrumentPages } from './instrument-pagination'
import { fetchBybitPublic } from './scan-execution'
import { prepareScan } from '../../shared/scan-contract'
import type { Settings } from './indicators'
import type { InstrumentRecord, TickerRecord } from './market-universe'

export async function prepareServerScan(settings: Settings, deadlineMs: number) {
  const [instruments, tickerResult] = await Promise.all([
    collectInstrumentPages(async cursor => {
      const query: Record<string, string> = { category: 'linear', limit: '1000' }
      if (cursor) query.cursor = cursor
      return fetchBybitPublic<{ list: InstrumentRecord[]; nextPageCursor?: string }>('/v5/market/instruments-info', query, deadlineMs)
    }),
    fetchBybitPublic<{ list: TickerRecord[] }>('/v5/market/tickers', { category: 'linear' }, deadlineMs),
  ])
  if (!Array.isArray(tickerResult.list)) throw new Error('Bybit ticker response is missing its list; market coverage is incomplete.')
  if (Date.now() >= deadlineMs) throw new Error('Market preparation exceeded its time budget; market coverage is incomplete.')
  return prepareScan(instruments, tickerResult.list, settings, Date.now())
}
