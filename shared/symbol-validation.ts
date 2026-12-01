export type SymbolIssueReason = 'invalid_type' | 'invalid_format' | 'duplicate'

export interface SymbolIssue {
  index: number
  symbol: unknown
  reason: SymbolIssueReason
  duplicateOfIndex?: number
}

// Bybit symbols have an alphanumeric base and quote. A one-character base is
// valid (for example, AUSDT), so require one or more characters before USDT.
const MANIFEST_SYMBOL_PATTERN = /^[A-Z0-9]{1,30}USDT$/

export function inspectManifestSymbols(values: readonly unknown[]): SymbolIssue[] {
  const issues: SymbolIssue[] = []
  const firstIndexByCanonicalSymbol = new Map<string, number>()

  values.forEach((value, index) => {
    if (typeof value !== 'string') {
      issues.push({ index, symbol: value, reason: 'invalid_type' })
      return
    }

    if (!MANIFEST_SYMBOL_PATTERN.test(value)) {
      issues.push({ index, symbol: value, reason: 'invalid_format' })
    }

    const canonical = value.toUpperCase()
    const firstIndex = firstIndexByCanonicalSymbol.get(canonical)
    if (firstIndex !== undefined) {
      issues.push({ index, symbol: value, reason: 'duplicate', duplicateOfIndex: firstIndex })
    } else {
      firstIndexByCanonicalSymbol.set(canonical, index)
    }
  })

  return issues
}

export function inspectDuplicateSourceSymbols(values: readonly unknown[]): SymbolIssue[] {
  const issues: SymbolIssue[] = []
  const firstIndexByCanonicalSymbol = new Map<string, number>()

  values.forEach((value, index) => {
    if (typeof value !== 'string') {
      issues.push({ index, symbol: value, reason: 'invalid_type' })
      return
    }
    if (!/^[A-Z0-9]{1,50}$/i.test(value)) {
      issues.push({ index, symbol: value, reason: 'invalid_format' })
      return
    }
    const canonical = value.toUpperCase()
    const firstIndex = firstIndexByCanonicalSymbol.get(canonical)
    if (firstIndex !== undefined) {
      issues.push({ index, symbol: value, reason: 'duplicate', duplicateOfIndex: firstIndex })
    } else {
      firstIndexByCanonicalSymbol.set(canonical, index)
    }
  })

  return issues
}

export function formatSymbolIssues(label: string, issues: readonly SymbolIssue[], maximumShown = 20): string {
  const details = issues.slice(0, maximumShown).map(issue => {
    const symbol = typeof issue.symbol === 'string'
      ? JSON.stringify(issue.symbol.length > 100 ? `${issue.symbol.slice(0, 97)}...` : issue.symbol)
      : `<${issue.symbol === null ? 'null' : typeof issue.symbol}>`
    const duplicate = issue.duplicateOfIndex === undefined ? '' : ` (first seen at index ${issue.duplicateOfIndex})`
    return `${symbol}: ${issue.reason} at index ${issue.index}${duplicate}`
  })
  const remainder = issues.length > maximumShown ? `; and ${issues.length - maximumShown} more` : ''
  return `${label}: ${details.join('; ')}${remainder}.`
}
