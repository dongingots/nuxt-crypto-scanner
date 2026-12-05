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

declare module 'node:fs/promises' {
  interface ScannerFileHandle {
    writeFile(data: string, encoding: 'utf8'): Promise<void>
    sync(): Promise<void>
    close(): Promise<void>
  }
  export function open(path: string, flags: string, mode?: number): Promise<ScannerFileHandle>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function stat(path: string): Promise<{ mode: number }>
  export function unlink(path: string): Promise<void>
}

declare module 'node:path' {
  export function dirname(path: string): string
  export function join(...paths: string[]): string
}
