import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, restoreStoredSettings } from '../app/utils/strategy-settings'

describe('strategy settings persistence', () => {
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
