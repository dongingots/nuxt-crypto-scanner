import { randomUUID } from 'node:crypto'
import { open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { StrategySettings } from '../../app/utils/strategy-config'
import { parseSettings, ScanValidationError } from '../../shared/scan-contract'

const SETTINGS_KEYS = [
  'minimumTurnover',
  'maximumCoinPrice',
  'emaFilterEnabled',
  'rsiMaximum',
  'minimumHeikinAshiIncrease',
  'requirePreviousHeikinAshiRedOrDoji',
] as const satisfies readonly (keyof StrategySettings)[]

const saveQueues = new Map<string, Promise<unknown>>()

export class DevStrategyDefaultsError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message)
    this.name = 'DevStrategyDefaultsError'
  }
}

export function validateCompleteStrategySettings(input: unknown): StrategySettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DevStrategyDefaultsError('A complete strategy settings object is required.')
  }
  const body = input as Record<string, unknown>
  if (Object.keys(body).length !== SETTINGS_KEYS.length || SETTINGS_KEYS.some(key => !Object.hasOwn(body, key))) {
    throw new DevStrategyDefaultsError('All strategy settings must be submitted; partial settings are not accepted.')
  }
  for (const key of SETTINGS_KEYS) {
    const value = body[key]
    const isBoolean = key === 'emaFilterEnabled' || key === 'requirePreviousHeikinAshiRedOrDoji'
    if (isBoolean ? typeof value !== 'boolean' : typeof value !== 'number') {
      throw new DevStrategyDefaultsError(`Invalid ${key}.`)
    }
  }
  try {
    return parseSettings(body)
  } catch (error) {
    if (error instanceof ScanValidationError) throw new DevStrategyDefaultsError(error.message)
    throw error
  }
}

function loopbackHost(hostname: string) {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return normalized === 'localhost' || normalized === '::1' || /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(normalized)
}

function isLoopbackAddress(address: string | undefined) {
  if (!address) return false
  const normalized = address.toLowerCase()
  if (loopbackHost(normalized)) return true
  const dottedMapped = normalized.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (dottedMapped) return loopbackHost(dottedMapped[1]!)
  const hexMapped = normalized.match(/^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/)
  if (!hexMapped) return false
  const high = Number.parseInt(hexMapped[1]!, 16)
  return (high >>> 8) === 127
}

function isNitroLocalWorkerTransport(address: string | undefined) {
  if (!address) return false
  if (/^\0nitro-worker-\d+-\d+-\d+-\d+\.sock$/.test(address)) return true
  return /^\\\\\.\\pipe\\nitro-worker-\d+-\d+-\d+-\d+\.sock$/i.test(address)
}

export function validateDevRequestAccess(isDevelopment: boolean, remoteAddress: string | undefined, origin: string | undefined, hostHeader: string | undefined, localTransportAddress?: string) {
  if (!isDevelopment) throw new DevStrategyDefaultsError('Development-only endpoint is unavailable.', 404)
  if (!origin || !hostHeader) throw new DevStrategyDefaultsError('A valid local browser origin is required.', 403)
  let parsed: URL
  try { parsed = new URL(origin) } catch { throw new DevStrategyDefaultsError('Invalid request origin.', 403) }
  if (parsed.protocol !== 'http:' || !loopbackHost(parsed.hostname) || parsed.host.toLowerCase() !== hostHeader.toLowerCase()) {
    throw new DevStrategyDefaultsError('Request origin is not an allowed local origin.', 403)
  }
  const directLocalPeer = isLoopbackAddress(remoteAddress)
  // Nitro dev mode forwards HTTP requests to its worker over a local Unix
  // domain socket/named pipe. That worker socket has no TCP remoteAddress;
  // accept only Nitro's recognizable local IPC address, after the local
  // Origin and Host checks above. Forwarded IP headers are deliberately ignored.
  const localNitroPeer = remoteAddress === undefined && isNitroLocalWorkerTransport(localTransportAddress)
  if (!directLocalPeer && !localNitroPeer) throw new DevStrategyDefaultsError('Request must come from the local machine.', 403)
}

function sourceObject(source: string) {
  const matches = [...source.matchAll(/export\s+const\s+DEFAULT_STRATEGY_SETTINGS\s*:\s*Readonly<StrategySettings>\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\s*\)/g)]
  const definition = matches[0]
  if (matches.length !== 1 || !definition || definition.index === undefined || definition[1] === undefined) throw new DevStrategyDefaultsError('Could not safely identify the shared strategy defaults source.', 500)
  const body = definition[1]
  const bodyOffset = definition.index + definition[0].indexOf(body)
  const values: Partial<StrategySettings> = {}
  const valueSpans: Array<{ start: number; end: number; key: keyof StrategySettings }> = []
  for (const key of SETTINGS_KEYS) {
    const match = body.match(new RegExp(`(?:^|\\n)([ \\t]*${key}[ \\t]*:[ \\t]*)(true|false|-?(?:\\d(?:_?\\d)*(?:\\.(?:\\d(?:_?\\d)*)?)?|\\.\\d(?:_?\\d)*)(?:e[+-]?\\d(?:_?\\d)*)?)(?=[ \\t]*(?:,|\\/\\/|\\/\\*|$))`, 'im'))
    if (!match || match.index === undefined || match[2] === undefined) throw new DevStrategyDefaultsError(`Could not read existing ${key} default.`, 500)
    const token = match[2]
    const raw = token.replaceAll('_', '')
    if (raw === 'true' || raw === 'false') Object.assign(values, { [key]: raw === 'true' })
    else if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) Object.assign(values, { [key]: Number(raw) })
    else throw new DevStrategyDefaultsError(`Existing ${key} default is not a supported literal.`, 500)
    const valueStartInBody = match.index + match[0].length - token.length
    valueSpans.push({ start: bodyOffset + valueStartInBody, end: bodyOffset + valueStartInBody + token.length, key })
  }
  const start = definition.index
  const end = start + definition[0].length
  const versionMatches = [...source.matchAll(/export\s+const\s+STRATEGY_DEFAULTS_VERSION\s*=\s*(\d+)\b/g)]
  const versionDefinition = versionMatches[0]
  if (versionMatches.length !== 1 || !versionDefinition || versionDefinition.index === undefined || versionDefinition[1] === undefined) throw new DevStrategyDefaultsError('Could not safely identify the defaults version.', 500)
  return { values: values as StrategySettings, valueSpans, start, end, version: Number(versionDefinition[1]), versionStart: versionDefinition.index, versionEnd: versionDefinition.index + versionDefinition[0].length }
}

export function serializeStrategyDefaults(source: string, input: unknown) {
  const settings = validateCompleteStrategySettings(input)
  const current = sourceObject(source)
  const changed = SETTINGS_KEYS.some(key => settings[key] !== current.values[key])
  let output = source
  for (const span of [...current.valueSpans].sort((left, right) => right.start - left.start)) {
    output = `${output.slice(0, span.start)}${settings[span.key]}${output.slice(span.end)}`
  }
  if (changed) {
    const updatedVersion = current.version + 1
    const versionMatch = output.match(/export\s+const\s+STRATEGY_DEFAULTS_VERSION\s*=\s*\d+\b/)
    if (!versionMatch || versionMatch.index === undefined) throw new DevStrategyDefaultsError('Could not update strategy defaults version.', 500)
    output = `${output.slice(0, versionMatch.index)}export const STRATEGY_DEFAULTS_VERSION = ${updatedVersion}${output.slice(versionMatch.index + versionMatch[0].length)}`
  }
  return { source: output, settings, version: current.version + (changed ? 1 : 0), changed }
}

async function saveUnlocked(filePath: string, input: unknown) {
  let source: string
  try { source = await readFile(filePath, 'utf8') }
  catch (error) { throw new DevStrategyDefaultsError(`Could not save strategy defaults: ${error instanceof Error ? error.message : 'source file could not be read'}`, 500) }
  const result = serializeStrategyDefaults(source, input)
  if (!result.changed) return { settings: result.settings, version: result.version, changed: false }

  const temporaryPath = join(dirname(filePath), `.strategy-config.${randomUUID()}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const permissions = (await stat(filePath)).mode & 0o777
    handle = await open(temporaryPath, 'wx', permissions)
    await handle.writeFile(result.source, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporaryPath, filePath)
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await unlink(temporaryPath).catch(() => undefined)
    throw new DevStrategyDefaultsError(`Could not save strategy defaults: ${error instanceof Error ? error.message : 'file operation failed'}`, 500)
  }
  return { settings: result.settings, version: result.version, changed: true }
}

export function saveStrategyDefaults(input: unknown, filePath = join((globalThis as typeof globalThis & { process: { cwd(): string } }).process.cwd(), 'app', 'utils', 'strategy-config.ts')) {
  const previous = saveQueues.get(filePath) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(() => saveUnlocked(filePath, input))
  saveQueues.set(filePath, current)
  return current.finally(() => { if (saveQueues.get(filePath) === current) saveQueues.delete(filePath) })
}
