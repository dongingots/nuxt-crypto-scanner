const requestTimes = new Map<string, number[]>()
const activeKeys = new Set<string>()

// Best-effort per-process controls. Vercel instances do not share this state.
export function allowProcessRate(key: string, maximum: number, windowMs: number, nowMs = Date.now()) {
  for (const [storedKey, times] of requestTimes) {
    const stillRecent = times.filter(time => nowMs - time < windowMs)
    if (stillRecent.length) requestTimes.set(storedKey, stillRecent)
    else requestTimes.delete(storedKey)
  }
  const recent = (requestTimes.get(key) ?? []).filter(time => nowMs - time < windowMs)
  if (recent.length >= maximum) return false
  recent.push(nowMs)
  requestTimes.set(key, recent)
  return true
}

export function acquireProcessLock(key: string) {
  if (activeKeys.has(key)) return false
  activeKeys.add(key)
  return true
}

export function releaseProcessLock(key: string) { activeKeys.delete(key) }
