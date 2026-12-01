/** Minimal strict declarations for the Node crypto APIs used by server-only scan-contract.ts.
 * The npm registry is unavailable in the current environment, so @types/node cannot be installed here.
 */
declare module 'node:crypto' {
  interface ScannerHash {
    update(data: string): ScannerHash
    digest(encoding: 'hex'): string
  }

  export function createHash(algorithm: 'sha256'): ScannerHash
  export function randomUUID(): string
}
