import { describe, expect, it } from 'vitest'

const exclusions = new Set(['BTC', 'ETH', 'DAI', 'FDUSD', 'PYUSD', 'TUSD', 'USDC', 'USDE', 'USDD', 'USDP', 'USTC'])
function eligible(instruments: Record<string, string>[], tickers: Record<string, string>[], maxPrice: number, minTurnover: number) {
  const tickerMap = new Map(tickers.map(t => [t.symbol, t]))
  return instruments.flatMap(i => {
    const ticker = tickerMap.get(i.symbol), base = i.baseCoin
    if (i.status !== 'Trading' || i.contractType !== 'LinearPerpetual' || i.quoteCoin !== 'USDT' || i.settleCoin !== 'USDT' || exclusions.has(base) || !ticker) return []
    const price = Number(ticker.lastPrice), turnover = Number(ticker.turnover24h)
    return Number.isFinite(price) && price > 0 && price <= maxPrice && Number.isFinite(turnover) && turnover >= minTurnover ? [i.symbol] : []
  })
}

describe('Bybit market eligibility', () => {
  it('keeps only active, non-excluded, liquid USDT perpetuals at or below the price cap', () => {
    const instrument = (symbol: string, baseCoin: string, status = 'Trading', contractType = 'LinearPerpetual') => ({ symbol, baseCoin, status, contractType, quoteCoin: 'USDT', settleCoin: 'USDT' })
    const instruments = [instrument('ALTUSDT', 'ALT'), instrument('BTCUSDT', 'BTC'), instrument('HIGHUSDT', 'HIGH'), instrument('LOWUSDT', 'LOW'), instrument('SPOTUSDT', 'SPOT', 'Trading', 'Spot'), instrument('OFFUSDT', 'OFF', 'Settling')]
    const tickers = [{ symbol: 'ALTUSDT', lastPrice: '10', turnover24h: '250000' }, { symbol: 'BTCUSDT', lastPrice: '1', turnover24h: '900000' }, { symbol: 'HIGHUSDT', lastPrice: '10.01', turnover24h: '900000' }, { symbol: 'LOWUSDT', lastPrice: '5', turnover24h: '249999' }, { symbol: 'SPOTUSDT', lastPrice: '1', turnover24h: '900000' }, { symbol: 'OFFUSDT', lastPrice: '1', turnover24h: '900000' }]
    expect(eligible(instruments, tickers, 10, 250000)).toEqual(['ALTUSDT'])
  })
})
