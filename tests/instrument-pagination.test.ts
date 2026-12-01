import { describe, expect, it } from 'vitest'
import { collectInstrumentPages } from '../server/utils/instrument-pagination'

describe('Bybit instrument pagination', () => {
  it('rejects a cursor cycle longer than one page and does not return a partial universe', async () => {
    const requested: (string | undefined)[] = []
    await expect(collectInstrumentPages(async cursor => {
      requested.push(cursor)
      if (requested.length === 1) return { list: [{ symbol: 'AUSDT' }], nextPageCursor: 'cursor-a' }
      if (requested.length === 2) return { list: [{ symbol: 'BUSDT' }], nextPageCursor: 'cursor-b' }
      return { list: [{ symbol: 'CUSDT' }], nextPageCursor: 'cursor-a' }
    })).rejects.toThrow('cursor cycle detected; market coverage is incomplete')
    expect(requested).toEqual([undefined, 'cursor-a', 'cursor-b'])
  })

  it('collects all pages when cursors are unique', async () => {
    const records = await collectInstrumentPages(async cursor => cursor
      ? { list: [{ symbol: 'LASTUSDT' }] }
      : { list: [{ symbol: 'FIRSTUSDT' }], nextPageCursor: 'next' })
    expect(records.map(row => row.symbol)).toEqual(['FIRSTUSDT', 'LASTUSDT'])
  })
})
