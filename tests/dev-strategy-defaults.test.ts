import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_STRATEGY_SETTINGS } from '../app/utils/strategy-config'
import { parseSettings } from '../shared/scan-contract'
import { DevStrategyDefaultsError, saveStrategyDefaults, serializeStrategyDefaults, validateCompleteStrategySettings, validateDevRequestAccess } from '../server/utils/dev-strategy-defaults'

const configFixture = `// Preserve this header comment.\nexport interface StrategySettings {\n  minimumTurnover: number\n}\nexport const DEFAULT_STRATEGY_SETTINGS: Readonly<StrategySettings> = Object.freeze({\n  minimumTurnover: 250_000, // Preserve this field comment.\n  maximumCoinPrice: 10,\n  emaFilterEnabled: true,\n  rsiMaximum: 65,\n  minimumHeikinAshiIncrease: 5,\n  requirePreviousHeikinAshiRedOrDoji: true,\n})\n\n// Preserve unrelated helpers and exports.\nexport const STRATEGY_DEFAULTS_VERSION = 4\nexport const untouched = 'keep me'\n`
const customSettings = { ...DEFAULT_STRATEGY_SETTINGS, minimumTurnover: 500_000, rsiMaximum: 70 }
let fixtureDirectory = ''
const cleanup = async () => { if (fixtureDirectory) await rm(fixtureDirectory, { recursive: true, force: true }); fixtureDirectory = '' }

afterEach(cleanup)
async function fixtureFile() {
  fixtureDirectory = await mkdtemp(join(tmpdir(), 'scanner-defaults-'))
  const path = join(fixtureDirectory, 'strategy-config.ts')
  await writeFile(path, configFixture, 'utf8')
  return path
}

describe('development strategy defaults editor', () => {
  it('validates complete settings with existing server rules and keeps scanner defaults synchronized', () => {
    expect(validateCompleteStrategySettings(DEFAULT_STRATEGY_SETTINGS)).toEqual(parseSettings({}))
    expect(validateCompleteStrategySettings(customSettings)).toEqual(customSettings)
    expect(() => validateCompleteStrategySettings({ rsiMaximum: 70 })).toThrow(/submitted|partial/)
    expect(() => validateCompleteStrategySettings({ ...customSettings, maximumCoinPrice: Infinity })).toThrow(/maximumCoinPrice/)
    expect(() => validateCompleteStrategySettings({ ...customSettings, extra: 1 })).toThrow(/submitted|partial/)
  })

  it('allows only development requests from loopback with a matching local origin', () => {
    expect(() => validateDevRequestAccess(true, '::1', 'http://localhost:3000', 'localhost:3000')).not.toThrow()
    expect(() => validateDevRequestAccess(true, '127.0.0.1', 'http://127.0.0.1:3000', '127.0.0.1:3000')).not.toThrow()
    expect(() => validateDevRequestAccess(true, '127.42.0.8', 'http://localhost:3000', 'localhost:3000')).not.toThrow()
    expect(() => validateDevRequestAccess(true, '::ffff:127.0.0.1', 'http://localhost:3000', 'localhost:3000')).not.toThrow()
    expect(() => validateDevRequestAccess(true, '::ffff:7f00:1', 'http://localhost:3000', 'localhost:3000')).not.toThrow()
    expect(() => validateDevRequestAccess(false, '::1', 'http://localhost:3000', 'localhost:3000')).toThrow(DevStrategyDefaultsError)
    expect(() => validateDevRequestAccess(false, '::1', 'http://localhost:3000', 'localhost:3000')).toThrow(/unavailable/)
    expect(() => validateDevRequestAccess(true, '192.0.2.8', 'http://localhost:3000', 'localhost:3000')).toThrow(/local machine/)
    expect(() => validateDevRequestAccess(true, '172.19.0.1', 'http://localhost:3000', 'localhost:3000', '\0nitro-worker-1-1-1-1.sock')).toThrow(/local machine/)
    expect(() => validateDevRequestAccess(true, '::ffff:192.168.1.2', 'http://localhost:3000', 'localhost:3000')).toThrow(/local machine/)
    expect(() => validateDevRequestAccess(true, '127.999.1.1', 'http://localhost:3000', 'localhost:3000')).toThrow(/local machine/)
    expect(() => validateDevRequestAccess(true, undefined, 'http://localhost:3000', 'localhost:3000')).toThrow(/local machine/)
    expect(() => validateDevRequestAccess(true, undefined, 'http://localhost:3000', 'localhost:3000', '/tmp/not-a-nitro-socket')).toThrow(/local machine/)
    expect(() => validateDevRequestAccess(true, undefined, 'http://localhost:3000', 'localhost:3000', '\\\\.\\pipe\\nitro-worker-1-1-1-1.sock')).not.toThrow()
    expect(() => validateDevRequestAccess(true, undefined, 'http://localhost:3000', 'localhost:3000', '\0nitro-worker-1-1-1-1.sock')).not.toThrow()
    expect(() => validateDevRequestAccess(true, '::1', 'https://evil.example', 'evil.example')).toThrow(/local origin/)
    expect(() => validateDevRequestAccess(true, '::1', 'http://localhost:3000', 'evil.example')).toThrow(/local origin/)
    expect(() => validateDevRequestAccess(true, '::1', undefined, 'localhost:3000')).toThrow(/origin/)
  })

  it('serializes only the shared defaults, increments version on changes, and preserves unrelated source content', () => {
    const result = serializeStrategyDefaults(configFixture, customSettings)
    expect(result.changed).toBe(true)
    expect(result.version).toBe(5)
    expect(result.source).toContain('// Preserve this header comment.')
    expect(result.source).toContain('// Preserve this field comment.')
    expect(result.source).toContain("export const untouched = 'keep me'")
    expect(result.source).toContain('minimumTurnover: 500000,')
    expect(result.source).toContain('STRATEGY_DEFAULTS_VERSION = 5')
    expect(serializeStrategyDefaults(result.source, customSettings)).toMatchObject({ changed: false, version: 5 })
    expect(serializeStrategyDefaults(configFixture, DEFAULT_STRATEGY_SETTINGS)).toMatchObject({ changed: false, version: 4 })
  })

  it('rejects malformed source rather than making a partial edit', () => {
    expect(() => serializeStrategyDefaults('export const whatever = 1', customSettings)).toThrow(/identify/)
  })

  it('writes the fixture and returns the synchronized defaults', async () => {
    const path = await fixtureFile()
    await expect(saveStrategyDefaults(customSettings, path)).resolves.toMatchObject({ settings: customSettings, version: 5, changed: true })
    const source = await readFile(path, 'utf8')
    expect(source).toContain('minimumTurnover: 500000,')
    expect(source).toContain("export const untouched = 'keep me'")
    expect(await (await import('node:fs/promises')).readdir(fixtureDirectory)).not.toContain('.strategy-config.tmp')
  })

  it('reports filesystem write failures without claiming success', async () => {
    const path = join(tmpdir(), `scanner-missing-${Date.now()}`, 'missing', 'config.ts')
    await expect(saveStrategyDefaults(customSettings, path)).rejects.toThrow(/Could not save strategy defaults/)
  })

  it('serializes concurrent saves against the latest file content', async () => {
    const path = await fixtureFile()
    const second = { ...DEFAULT_STRATEGY_SETTINGS, rsiMaximum: 80 }
    const [firstResult, secondResult] = await Promise.all([
      saveStrategyDefaults(customSettings, path),
      saveStrategyDefaults(second, path),
    ])
    expect(firstResult.version).toBe(5)
    expect(secondResult.version).toBe(6)
    expect(secondResult.settings).toEqual(second)
    const source = await readFile(path, 'utf8')
    expect(source).toContain('rsiMaximum: 80,')
    expect(source).toContain('STRATEGY_DEFAULTS_VERSION = 6')
  })
})
