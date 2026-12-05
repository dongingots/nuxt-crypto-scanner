import { DEFAULT_STRATEGY_SETTINGS, STRATEGY_DEFAULTS_VERSION } from './strategy-config'
import type { Settings } from '../../server/utils/indicators'

export const DEFAULT_SETTINGS: Settings = DEFAULT_STRATEGY_SETTINGS

type StoredSettings = { version: number; overrides: Partial<Settings> }
const LEGACY_V1_DEFAULTS: Settings = {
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
  let values: Record<string, unknown>
  if (stored.version === STRATEGY_DEFAULTS_VERSION && stored.overrides && typeof stored.overrides === 'object') {
    values = stored.overrides as Record<string, unknown>
  } else if (stored.version === undefined) {
    // v1 stored every field. Drop values equal to the old defaults so deployments
    // can adopt new shared defaults while retaining values users actually changed.
    values = {}
    for (const key of Object.keys(LEGACY_V1_DEFAULTS) as (keyof Settings)[]) {
      if (stored[key] !== undefined && stored[key] !== LEGACY_V1_DEFAULTS[key]) Object.assign(values, { [key]: stored[key] })
    }
  } else {
    values = {}
  }
  const readNumber = (key: keyof Settings, min: number, max: number) => {
    const value = values[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : DEFAULT_SETTINGS[key] as number
  }
  return {
    minimumTurnover: readNumber('minimumTurnover', 0, 1e15),
    maximumCoinPrice: readNumber('maximumCoinPrice', 0.00000001, 1e12),
    emaFilterEnabled: typeof values.emaFilterEnabled === 'boolean' ? values.emaFilterEnabled : DEFAULT_SETTINGS.emaFilterEnabled,
    rsiMaximum: readNumber('rsiMaximum', 0, 100),
    minimumHeikinAshiIncrease: readNumber('minimumHeikinAshiIncrease', 0, 1e6),
    requirePreviousHeikinAshiRedOrDoji: typeof values.requirePreviousHeikinAshiRedOrDoji === 'boolean' ? values.requirePreviousHeikinAshiRedOrDoji : DEFAULT_SETTINGS.requirePreviousHeikinAshiRedOrDoji,
  }
}

export function serializeStoredSettings(settings: Settings): StoredSettings {
  const overrides: Partial<Settings> = {}
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    if (settings[key] !== DEFAULT_SETTINGS[key]) Object.assign(overrides, { [key]: settings[key] })
  }
  return { version: STRATEGY_DEFAULTS_VERSION, overrides }
}
