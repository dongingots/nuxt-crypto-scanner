import { readBody } from 'h3'
import { DevStrategyDefaultsError, saveStrategyDefaults, validateCompleteStrategySettings, validateDevRequestAccess } from '../../utils/dev-strategy-defaults'

export default defineEventHandler(async (event) => {
  try {
    const socket = event.node.req.socket as typeof event.node.req.socket & {
      server?: { address?: () => string | { address: string; port: number } | null }
    }
    const address = socket.server?.address?.()
    validateDevRequestAccess(
      import.meta.dev,
      event.node.req.socket.remoteAddress,
      event.node.req.headers.origin,
      event.node.req.headers.host,
      typeof address === 'string' ? address : undefined,
    )
    const input = validateCompleteStrategySettings(await readBody(event))
    return await saveStrategyDefaults(input)
  } catch (error) {
    if (error instanceof DevStrategyDefaultsError) {
      throw createError({ statusCode: error.statusCode, statusMessage: error.message })
    }
    throw error
  }
})
