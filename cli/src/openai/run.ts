import path from 'path'

import { listOpenAiModels } from './models'
import { startOpenAiServer } from './server'
import { setProjectRoot } from '../project-files'
import { getAuthTokenDetails, loadStoredAuthToken } from '../utils/auth'

export const DEFAULT_OPENAI_PORT = 20128

/**
 * Serves a local OpenAI-compatible API so any editor or client can use every
 * Freebuff model. Requests are authorized with the local Freebuff login and
 * forwarded to Freebuff's chat-completions endpoint.
 */
export async function runOpenAiServer(options: {
  host?: string
  port?: number
  cwd?: string
}): Promise<void> {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? DEFAULT_OPENAI_PORT
  const cwd = path.resolve(options.cwd ?? process.cwd())
  process.chdir(cwd)
  setProjectRoot(cwd)

  await loadStoredAuthToken()
  const models = listOpenAiModels()
  const server = await startOpenAiServer({ host, port, models })
  const credentials = getAuthTokenDetails()

  console.error(`[openai] Freebuff API listening on ${server.url}`)
  console.error(`[openai] ${models.length} models: GET ${server.url}/models`)
  console.error(
    credentials.token
      ? `[openai] Using a Freebuff login (${credentials.source})`
      : '[openai] No Freebuff login found; run `freebuff login` before sending prompts',
  )

  const stop = () => {
    void server.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
