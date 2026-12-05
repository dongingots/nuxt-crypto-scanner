export interface StrategySettings {
  minimumTurnover: number
  maximumCoinPrice: number
  emaFilterEnabled: boolean
  rsiMaximum: number
  minimumHeikinAshiIncrease: number
  requirePreviousHeikinAshiRedOrDoji: boolean
}

// Canonical defaults used by both the browser scanner and automated server scans.
export const DEFAULT_STRATEGY_SETTINGS: Readonly<StrategySettings> = Object.freeze({
  minimumTurnover: 1000000,
  maximumCoinPrice: 10,
  emaFilterEnabled: false,
  rsiMaximum: 80,
  minimumHeikinAshiIncrease: 4,
  requirePreviousHeikinAshiRedOrDoji: true,
})

export const STRATEGY_DEFAULTS_VERSION = 3
