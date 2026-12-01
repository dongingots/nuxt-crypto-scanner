import { inspectCandleRows, type CandleDiagnostics } from './indicators'

export interface CandlePage { list: unknown[] }
export interface PagedCandles {
  rows: unknown[]
  diagnostics: CandleDiagnostics
  pageCount: number
  requestedEnds: (number | undefined)[]
  pageDiagnostics: { requestedEnd: number | undefined; returnedCount: number; earliestTimestamp: number | null; latestTimestamp: number | null }[]
}

export async function collectClosedCandlePages(
  fetchPage: (end?: number) => Promise<CandlePage>,
  options: { pageLimit?: number; maxPages?: number; required?: number; intervalMs?: number; now?: () => number } = {},
): Promise<PagedCandles> {
  const pageLimit = options.pageLimit ?? 200, maxPages = options.maxPages ?? 4
  const required = options.required ?? 400, intervalMs = options.intervalMs ?? 14_400_000, now = options.now ?? Date.now
  const pages: unknown[][] = [], requestedEnds: (number | undefined)[] = [], pageDiagnostics: PagedCandles['pageDiagnostics'] = []
  let end: number | undefined
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    requestedEnds.push(end)
    const page = await fetchPage(end)
    if (!Array.isArray(page.list)) throw new Error('Bybit candle response is missing its list.')
    pages.push(page.list)
    const pageTimestamps = page.list.flatMap(row => Array.isArray(row) && Number.isSafeInteger(Number(row[0])) ? [Number(row[0])] : [])
    pageDiagnostics.push({ requestedEnd: end, returnedCount: page.list.length, earliestTimestamp: pageTimestamps.length ? Math.min(...pageTimestamps) : null, latestTimestamp: pageTimestamps.length ? Math.max(...pageTimestamps) : null })
    const rows = pages.flat(), inspected = inspectCandleRows(rows, now(), required, intervalMs)
    if (!inspected.diagnostics.failureReason) return { rows, diagnostics: inspected.diagnostics, pageCount: pages.length, requestedEnds, pageDiagnostics }

    // A short page can reflect exchange retention/availability, not end of history.
    // Continue whenever the response is nonempty and its oldest timestamp moves back.
    const pageTimes = page.list.flatMap(row => Array.isArray(row) && Number.isSafeInteger(Number(row[0])) ? [Number(row[0])] : [])
    const oldest = pageTimes.length ? Math.min(...pageTimes) : null
    if (oldest === null || page.list.length === 0) break
    const nextEnd = oldest - 1
    if (end !== undefined && nextEnd >= end) break
    end = nextEnd
  }
  const rows = pages.flat()
  return { rows, diagnostics: inspectCandleRows(rows, now(), required, intervalMs).diagnostics, pageCount: pages.length, requestedEnds, pageDiagnostics }
}
