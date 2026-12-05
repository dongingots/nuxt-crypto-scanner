import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, restoreStoredSettings, serializeStoredSettings } from '../app/utils/strategy-settings'
import { DEFAULT_STRATEGY_SETTINGS, STRATEGY_DEFAULTS_VERSION } from '../app/utils/strategy-config'
import { parseSettings } from '../shared/scan-contract'

describe('strategy settings persistence', () => {
  it('uses the shared typed configuration in the frontend and automated settings parser', () => {
    expect(DEFAULT_SETTINGS).toEqual(DEFAULT_STRATEGY_SETTINGS)
    expect(parseSettings({})).toEqual(DEFAULT_STRATEGY_SETTINGS)
  })

  it('keeps custom frontend overrides while allowing untouched legacy values to follow new defaults', () => {
    const saved = serializeStoredSettings({ ...DEFAULT_SETTINGS, rsiMaximum: 72, maximumCoinPrice: 20 })
    expect(saved.version).toBe(STRATEGY_DEFAULTS_VERSION)
    expect(saved.overrides).toEqual({ maximumCoinPrice: 20, rsiMaximum: 72 })
    expect(restoreStoredSettings(saved)).toEqual({ ...DEFAULT_SETTINGS, maximumCoinPrice: 20, rsiMaximum: 72 })
    expect(restoreStoredSettings({ minimumTurnover: 250_000, maximumCoinPrice: 20, emaFilterEnabled: true, rsiMaximum: 65, minimumHeikinAshiIncrease: 5, requirePreviousHeikinAshiRedOrDoji: true }))
      .toEqual({ ...DEFAULT_SETTINGS, maximumCoinPrice: 20 })
  })

  it('uses a 5% default Heikin Ashi increase threshold', () => {
    expect(DEFAULT_SETTINGS.minimumHeikinAshiIncrease).toBe(5)
    expect(restoreStoredSettings({}).minimumHeikinAshiIncrease).toBe(5)
  })

  it('defaults previous Heikin Ashi confirmation to on and restores its persisted value', () => {
    expect(DEFAULT_SETTINGS.requirePreviousHeikinAshiRedOrDoji).toBe(true)
    expect(restoreStoredSettings({}).requirePreviousHeikinAshiRedOrDoji).toBe(true)
    expect(restoreStoredSettings({ requirePreviousHeikinAshiRedOrDoji: false }).requirePreviousHeikinAshiRedOrDoji).toBe(false)
    expect(restoreStoredSettings({ requirePreviousHeikinAshiRedOrDoji: 'false' }).requirePreviousHeikinAshiRedOrDoji).toBe(true)
  })

  it('restores a persisted custom Heikin Ashi increase threshold', () => {
    const stored = JSON.parse(JSON.stringify({ ...DEFAULT_SETTINGS, minimumHeikinAshiIncrease: 7.25 }))
    expect(restoreStoredSettings(stored).minimumHeikinAshiIncrease).toBe(7.25)
  })

  it('falls back safely for invalid or non-finite persisted thresholds', () => {
    expect(restoreStoredSettings({ minimumHeikinAshiIncrease: -1 }).minimumHeikinAshiIncrease).toBe(5)
    expect(restoreStoredSettings({ minimumHeikinAshiIncrease: 'not-a-number' }).minimumHeikinAshiIncrease).toBe(5)
    expect(restoreStoredSettings({ minimumHeikinAshiIncrease: null }).minimumHeikinAshiIncrease).toBe(5)
    expect(restoreStoredSettings({ minimumHeikinAshiIncrease: Infinity }).minimumHeikinAshiIncrease).toBe(5)
  })
})
