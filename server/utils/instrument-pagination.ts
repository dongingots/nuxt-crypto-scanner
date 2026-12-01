import type { InstrumentRecord } from './market-universe'

export interface InstrumentPage { list: InstrumentRecord[]; nextPageCursor?: string }
export async function collectInstrumentPages(fetchPage: (cursor?: string) => Promise<InstrumentPage>) {
  const instruments: InstrumentRecord[] = [], seenCursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await fetchPage(cursor)
    if (!Array.isArray(page.list)) throw new Error('Bybit instrument response did not contain a list; market coverage is incomplete.')
    instruments.push(...page.list)
    const next = page.nextPageCursor || undefined
    if (next && seenCursors.has(next)) throw new Error('Bybit instrument pagination cursor cycle detected; market coverage is incomplete.')
    if (next) seenCursors.add(next)
    cursor = next
  } while (cursor)
  return instruments
}
