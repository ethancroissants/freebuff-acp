import { createServer } from 'node:http'

import { getWebsiteUrl } from '@codebuff/sdk'

import { listOpenAiModels } from './models'
import { readLocalToken } from './token-store'
import {
  applyContextToBody,
  beginCompletion,
  completionHeaders,
  ensureCatalog,
  finishRun,
  isSessionGateRejection,
  modelHandle,
  SessionCache,
} from './upstream-context'
import { getAuthToken, loadStoredAuthToken } from '../utils/auth'

import type { OpenAiModel } from './models'
import type { IncomingMessage, ServerResponse } from 'node:http'

/** The largest completion request body accepted (prompts can be large). */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024

/** Values clients type into a local provider's "API key" field. */
const PLACEHOLDER_TOKENS = new Set([
  '',
  'freebuff',
  'none',
  'null',
  'local',
  'dummy',
  'x',
])

export type OpenAiServerOptions = {
  host?: string
  port?: number
  /** Injected in tests; defaults to global fetch. */
  fetchImpl?: typeof globalThis.fetch
  /** Resolves the Freebuff token used when the client sends no real key. */
  resolveToken?: () => Promise<string | undefined> | string | undefined
  /** Overrides the advertised model list (tests). */
  models?: OpenAiModel[]
  /** Freebuff API origin; defaults to the configured website URL. */
  baseUrl?: string
}

export type RunningOpenAiServer = {
  host: string
  port: number
  url: string
  close: () => Promise<void>
}

function corsHeaders(): Record<string, string> {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...corsHeaders(),
    ...extra,
  })
  res.end(text)
}

function openAiError(
  message: string,
  type: 'invalid_request_error' | 'authentication_error' | 'server_error',
  code?: string,
): { error: { message: string; type: string; code?: string } } {
  return { error: { message, type, ...(code ? { code } : {}) } }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_REQUEST_BYTES) {
      throw new Error('Request body is too large')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/** The token a request arrives with, when it is a real one. */
function clientToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (!header) return undefined
  const value = header.replace(/^Bearer\s+/i, '').trim()
  return PLACEHOLDER_TOKENS.has(value.toLowerCase()) ? undefined : value
}

async function defaultResolveToken(): Promise<string | undefined> {
  // A token saved as a file lives outside the keychain the official binary
  // owns; `freebuff login` writes the keychain entry.
  const fileToken = readLocalToken()?.token
  if (fileToken) return fileToken
  await loadStoredAuthToken()
  return getAuthToken()
}

/** `freebuff/openai/gpt-5` → `openai/gpt-5`, so a prefixed model still works. */
function normalizeModel(model: unknown): unknown {
  if (typeof model !== 'string') return model
  return model.startsWith('freebuff/') ? model.slice('freebuff/'.length) : model
}

function completionRequest(
  raw: Buffer,
  model: unknown,
  token: string,
  context: { runId?: string; instanceId?: string },
): { body: string; headers: Record<string, string> } {
  let parsed: Record<string, unknown> | null = null
  try {
    const value: unknown = JSON.parse(raw.toString('utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>
    }
  } catch {
    // Forward invalid JSON untouched; the backend answers with its own error.
  }
  if (parsed) {
    if (model !== undefined) parsed.model = model
    applyContextToBody(parsed, context)
  }
  return {
    body: parsed ? JSON.stringify(parsed) : raw.toString('utf8'),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'user-agent': 'freebuff-openai/1.0',
    },
  }
}

async function proxyCompletion(
  req: IncomingMessage,
  res: ServerResponse,
  options: Required<
    Pick<OpenAiServerOptions, 'fetchImpl' | 'resolveToken' | 'baseUrl'>
  > & { sessions: SessionCache },
): Promise<void> {
  let raw: Buffer
  try {
    raw = await readBody(req)
  } catch (error) {
    sendJson(
      res,
      413,
      openAiError(
        error instanceof Error ? error.message : 'Could not read the request body',
        'invalid_request_error',
      ),
    )
    return
  }

  let model: unknown
  try {
    model = normalizeModel(
      (JSON.parse(raw.toString('utf8')) as { model?: unknown }).model,
    )
  } catch {
    sendJson(
      res,
      400,
      openAiError('Request body must be JSON', 'invalid_request_error'),
    )
    return
  }

  const token = clientToken(req) ?? (await options.resolveToken())
  if (!token) {
    sendJson(
      res,
      401,
      openAiError(
        'Freebuff is not signed in. Run `freebuff-openai --login` (or `freebuff login`) in a terminal, then retry.',
        'authentication_error',
        'not_signed_in',
      ),
    )
    return
  }

  const baseUrl = (options.baseUrl ?? getWebsiteUrl()).replace(/\/+$/, '')
  const abort = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) abort.abort()
  })

  const modelId = typeof model === 'string' ? model : undefined
  const deps = {
    fetchImpl: options.fetchImpl,
    baseUrl,
    token,
    signal: abort.signal,
  }
  await ensureCatalog(deps)
  const context = await beginCompletion(deps, modelId, options.sessions)
  // A client sends the model id; the gateway wants the catalog handle.
  const wireModel = modelHandle(modelId) ?? model
  const { body, headers } = completionRequest(raw, wireModel, token, context)
  Object.assign(headers, await completionHeaders(deps, body))

  let upstream: Response
  try {
    upstream = await options.fetchImpl(`${baseUrl}/api/v1/chat/completions`, {
      method: 'POST',
      headers,
      body,
      signal: abort.signal,
    })
  } catch (error) {
    if (abort.signal.aborted) return
    sendJson(
      res,
      502,
      openAiError(
        error instanceof Error
          ? `Could not reach Freebuff: ${error.message}`
          : 'Could not reach Freebuff',
        'server_error',
      ),
    )
    return
  }

  if (!upstream.ok) {
    if (isSessionGateRejection(upstream.status)) {
      // The admitted window is gone; the next request should admit again.
      options.sessions.clear(modelId)
    }
    void finishRun(
      { fetchImpl: options.fetchImpl, baseUrl, token },
      context.runId,
    )
    const text = await upstream.text().catch(() => '')
    let message = text
    try {
      const parsed = JSON.parse(text) as { error?: unknown; message?: unknown }
      const detail = parsed.error ?? parsed.message
      if (typeof detail === 'string') message = detail
      else if (detail && typeof detail === 'object' && 'message' in detail)
        message = String((detail as { message: unknown }).message)
    } catch {
      // Keep the raw text.
    }
    sendJson(
      res,
      upstream.status,
      openAiError(
        message || `Freebuff answered HTTP ${upstream.status}`,
        upstream.status === 401
          ? 'authentication_error'
          : upstream.status >= 500
            ? 'server_error'
            : 'invalid_request_error',
      ),
    )
    return
  }

  res.writeHead(upstream.status, {
    'content-type':
      upstream.headers.get('content-type') ?? 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
    ...corsHeaders(),
  })
  res.socket?.setNoDelay(true)
  if (!upstream.body) {
    res.end()
    return
  }

  const reader = upstream.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!res.write(Buffer.from(value))) {
        await new Promise<void>((resolve) => res.once('drain', resolve))
      }
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      console.error('[openai] stream interrupted:', error)
    }
  } finally {
    res.end()
    void finishRun(
      { fetchImpl: options.fetchImpl, baseUrl, token },
      context.runId,
    )
  }
}

function requestPath(req: IncomingMessage): string {
  const url = new URL(req.url ?? '/', 'http://localhost')
  return url.pathname.replace(/\/+$/, '') || '/'
}

export async function startOpenAiServer(
  options: OpenAiServerOptions = {},
): Promise<RunningOpenAiServer> {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 20128
  const models = options.models ?? listOpenAiModels()
  const sessions = new SessionCache()
  const dependencies = {
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    resolveToken: options.resolveToken ?? defaultResolveToken,
    baseUrl: options.baseUrl ?? getWebsiteUrl(),
    sessions,
  }
  const byId = new Map(models.map((model) => [model.id, model]))

  const server = createServer((req, res) => {
    void (async () => {
      const path = requestPath(req)
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders())
        res.end()
        return
      }

      if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
        sendJson(res, 200, { object: 'list', data: models })
        return
      }

      const modelMatch = path.match(/^\/(?:v1\/)?models\/(.+)$/)
      if (req.method === 'GET' && modelMatch) {
        const id = decodeURIComponent(modelMatch[1]!)
        const model = byId.get(id)
        if (!model) {
          sendJson(
            res,
            404,
            openAiError(`Model ${id} does not exist`, 'invalid_request_error', 'model_not_found'),
          )
          return
        }
        sendJson(res, 200, model)
        return
      }

      if (
        req.method === 'POST' &&
        (path === '/v1/chat/completions' || path === '/chat/completions')
      ) {
        await proxyCompletion(req, res, dependencies)
        return
      }

      if (req.method === 'GET' && path === '/health') {
        sendJson(res, 200, { ok: true, service: 'freebuff', models: models.length })
        return
      }

      sendJson(res, 404, openAiError(`Unknown route ${path}`, 'invalid_request_error'))
    })().catch((error) => {
      console.error('[openai] request failed:', error)
      if (!res.headersSent) {
        sendJson(res, 500, openAiError('Internal server error', 'server_error'))
      } else {
        res.end()
      }
    })
  })

  // Completions stream for as long as the model runs.
  server.requestTimeout = 0
  server.timeout = 0

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  const boundPort =
    address && typeof address === 'object' ? address.port : port
  return {
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  }
}

