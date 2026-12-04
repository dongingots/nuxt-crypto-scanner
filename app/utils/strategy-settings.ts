import type { Settings } from '../../server/utils/indicators'

export const DEFAULT_SETTINGS: Settings = {
  minimumTurnover: 250_000,
  maximumCoinPrice: 10,
  emaFilterEnabled: true,
  rsiMaximum: 65,
  minimumHeikinAshiIncrease: 5,
  requirePreviousHeikinAshiRedOrDoji: true,
}

export function restoreStoredSettings(input: unknown): Settings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ...DEFAULT_SETTINGS }
  const stored = input as Record<string, unknown>
  const readNumber = (key: keyof Settings, min: number, max: number) => {
    const value = stored[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : DEFAULT_SETTINGS[key] as number
  }
  return {
    minimumTurnover: readNumber('minimumTurnover', 0, 1e15),
    maximumCoinPrice: readNumber('maximumCoinPrice', 0.00000001, 1e12),
    emaFilterEnabled: typeof stored.emaFilterEnabled === 'boolean' ? stored.emaFilterEnabled : DEFAULT_SETTINGS.emaFilterEnabled,
    rsiMaximum: readNumber('rsiMaximum', 0, 100),
    minimumHeikinAshiIncrease: readNumber('minimumHeikinAshiIncrease', 0, 1e6),
    requirePreviousHeikinAshiRedOrDoji: typeof stored.requirePreviousHeikinAshiRedOrDoji === 'boolean' ? stored.requirePreviousHeikinAshiRedOrDoji : DEFAULT_SETTINGS.requirePreviousHeikinAshiRedOrDoji,
  }
}
