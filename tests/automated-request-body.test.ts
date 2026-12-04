import type { H3Event } from 'h3'
import { describe, expect, it } from 'vitest'
import { AUTOMATED_REQUEST_MAX_BYTES, AutomatedRequestError, readAutomatedJsonBody } from '../server/utils/automated-endpoints'

function eventWithRawBody(body: Buffer | undefined, headers: Record<string, string> = {}) {
  const request = { method: 'POST', headers, rawBody: body } as never
  return { node: { req: request }, web: undefined } as unknown as H3Event
}

describe('automated JSON request body limits', () => {
  it('rejects an oversized actual body without relying on Content-Length', async () => {
    const request = {
      method: 'POST',
      headers: {},
      async *[Symbol.asyncIterator]() {
        yield Buffer.alloc(800_000, 32)
        yield Buffer.alloc(700_001, 32)
      },
    }
    await expect(readAutomatedJsonBody({ node: { req: request }, web: undefined } as unknown as H3Event))
      .rejects.toMatchObject({ statusCode: 413 } satisfies Partial<AutomatedRequestError>)
  })

  it('stops reading a chunked body as soon as it crosses the limit', async () => {
    let readCount = 0
    const request = {
      method: 'POST',
      headers: { 'transfer-encoding': 'chunked' },
      async *[Symbol.asyncIterator]() {
        readCount++
        yield Buffer.alloc(AUTOMATED_REQUEST_MAX_BYTES, 32)
        readCount++
        yield Buffer.from('x')
        readCount++
        yield Buffer.alloc(100_000)
      },
    }
    await expect(readAutomatedJsonBody({ node: { req: request }, web: undefined } as unknown as H3Event))
      .rejects.toMatchObject({ statusCode: 413 })
    expect(readCount).toBe(2)
  })

  it('rejects a body larger than the 1.5 MB limit', async () => {
    const body = Buffer.from(' '.repeat(AUTOMATED_REQUEST_MAX_BYTES + 1))
    await expect(readAutomatedJsonBody(eventWithRawBody(body, { 'content-length': String(body.byteLength) })))
      .rejects.toThrow('too large')
  })

  it('rejects invalid JSON', async () => {
    await expect(readAutomatedJsonBody(eventWithRawBody(Buffer.from('{bad json'))))
      .rejects.toThrow('valid JSON')
  })

  it('returns undefined for an empty body', async () => {
    expect(await readAutomatedJsonBody(eventWithRawBody(undefined))).toBeUndefined()
    expect(await readAutomatedJsonBody(eventWithRawBody(Buffer.alloc(0)))).toBeUndefined()
  })
})
