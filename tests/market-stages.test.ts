import { describe, expect, it } from 'vitest'
import { calculateMarketStages } from '../server/utils/market-universe'

const inst = (symbol: string, baseCoin: string, overrides: Record<string, string> = {}) => ({ symbol, baseCoin, quoteCoin: 'USDT', settleCoin: 'USDT', contractType: 'LinearPerpetual', status: 'Trading', ...overrides })
const ticker = (symbol: string, lastPrice: string, turnover24h?: string) => ({ symbol, lastPrice, turnover24h })

describe('market coverage stages', () => {
  it('counts distinct symbols at disjoint eligibility stages', () => {
    const instruments = [
      inst('ALTUSDT', 'ALT'), inst('BTCUSDT', 'BTC'), inst('ETHUSDT', 'ETH'), inst('DAIUSDT', 'DAI'), inst('USDCUSDT', 'USDC'),
      inst('HIGHUSDT', 'HIGH'), inst('BADUSDT', 'BAD'), inst('LOWUSDT', 'LOW'), inst('MISSINGTURNUSDT', 'MISSINGTURN'),
      inst('INACTIVEUSDT', 'INACTIVE', { status: 'Settling' }), inst('SPOTUSDT', 'SPOT', { contractType: 'Spot' }),
      inst('ALTUSDT', 'ALT'),
    ]
    const tickers = [ticker('ALTUSDT', '4', '500000'), ticker('BTCUSDT', '1', '500000'), ticker('ETHUSDT', '1', '500000'), ticker('DAIUSDT', '1', '500000'), ticker('USDCUSDT', '1', '500000'), ticker('HIGHUSDT', '11', '500000'), ticker('BADUSDT', 'NaN', '500000'), ticker('LOWUSDT', '4', '200000'), ticker('MISSINGTURNUSDT', '4')]
    const { stages, candidates, excludedSymbols } = calculateMarketStages(instruments, tickers, 10, 250000)
    expect(stages).toMatchObject({
      totalInstrumentRecordsRetrieved: 12,
      activeLinearUsdtPerpetualInstruments: 9,
      excludedSymbols: 4,
      invalidOrOverLimitPrices: 2,
      pairsPassingPriceFilter: 3,
      pairsFailingOrMissingTurnover: 2,
      pairsPassingPriceAndTurnover: 1,
      customLaravelExclusionsSupported: false,
    })
    expect(candidates.map(candidate => candidate.symbol)).toEqual(['ALTUSDT'])
    expect(excludedSymbols.sort()).toEqual(['BTCUSDT', 'DAIUSDT', 'ETHUSDT', 'USDCUSDT'])
    expect(stages.activeLinearUsdtPerpetualInstruments - stages.excludedSymbols).toBe(stages.invalidOrOverLimitPrices + stages.pairsPassingPriceFilter)
    expect(stages.pairsPassingPriceFilter).toBe(stages.pairsFailingOrMissingTurnover + stages.pairsPassingPriceAndTurnover)
  })

  it('treats absent turnover as missing even when the configured threshold is zero', () => {
    const result = calculateMarketStages([inst('ALTUSDT', 'ALT')], [ticker('ALTUSDT', '1')], 10, 0)
    expect(result.stages.pairsFailingOrMissingTurnover).toBe(1)
    expect(result.stages.pairsPassingPriceAndTurnover).toBe(0)
  })
})
