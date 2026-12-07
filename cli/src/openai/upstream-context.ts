import { randomUUID } from 'node:crypto'

import {
  FREEBUFF_INSTANCE_HEADER,
  FREEBUFF_MODEL_HEADER,
  FREEBUFF_SESSION_ADMISSION_PATH,
  FREEBUFF_WALLET_SPEND_LIMIT_HEADER,
} from '@codebuff/common/constants/freebuff-models'
import {
  FREEBUFF_SSE_GZIP_RECOVERY_HEADER,
  FREEBUFF_SSE_GZIP_RECOVERY_VALUE,
} from '@codebuff/common/constants/sse-compression'

import {
  applyFreebuffCatalog,
  fetchFreebuffModelCatalog,
} from '../utils/freebuff-model-catalog'
import { freebuffCatalogHandleFor } from '../utils/freebuff-model-directory'
import { freebuffCatalogCompletionHeaders } from '../utils/freebuff-device-key'
import { getFreebuffCatalog } from '../state/freebuff-catalog-store'

/**
 * Freebuff's chat-completions endpoint is not a bare OpenAI endpoint: it
 * requires an agent run (`runId`) that the CLI creates before its first
 * request, and it admits the free-mode session that request spends from.
 *
 * A local OpenAI client knows nothing about either, so the server creates both
 * per request and puts them where the backend looks for them:
 *   - POST /api/v1/agent-runs (START) → `runId`, sent in the body as both
 *     `runId` and `codebuff_metadata.run_id`, and closed with FINISH.
 *   - POST /api/v1/freebuff/session/admission → `instanceId`, sent as
 *     `x-freebuff-instance-id`; cached per model and re-admitted after a
 *     session-gate rejection.
 *
 * Both are best-effort: if the backend refuses one, the completion is still
 * forwarded, so a backend that no longer needs it keeps working and the real
 * upstream error is what the client sees.
 */

/** The agent a run is created for. Any registered agent works; the completion
 *  supplies its own model, so this only scopes accounting. */
const RUN_AGENT_ID = 'base2'

export type UpstreamContext = {
  runId?: string
  instanceId?: string
}

export type UpstreamDeps = {
  fetchImpl: typeof globalThis.fetch
  /** Freebuff origin, without a trailing slash. */
  baseUrl: string
  token: string
  signal?: AbortSignal
}

/** Completion headers that bind the request to its run and session. */
export function contextHeaders(
  context: UpstreamContext,
  model: unknown,
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (context.instanceId) headers[FREEBUFF_INSTANCE_HEADER] = context.instanceId
  if (typeof model === 'string' && model) {
    headers[FREEBUFF_MODEL_HEADER] = model
  }
  return headers
}

/**
 * Sessions are admitted per model and the backend refuses a second admission
 * for the same account while one is active, so the instance id is kept for the
 * server's lifetime. A session-gate rejection clears it (see
 * `isSessionGateRejection`).
 */
export class SessionCache {
  private readonly byModel = new Map<string, string>()

  get(model: string | undefined): string | undefined {
    return model ? this.byModel.get(model) : undefined
  }

  set(model: string, instanceId: string): void {
    this.byModel.set(model, instanceId)
  }

  clear(model: string | undefined): void {
    if (model) this.byModel.delete(model)
  }
}

/** The Freebuff session-gate codes, keyed by the status each is sent with. */
const SESSION_GATE_STATUSES = new Set([409, 410, 428])

/**
 * A rejection that means the admitted window is gone (or was never there), so
 * the next request should admit a new one. Deliberately coarse: any 409/410/428
 * from the completion clears the cache, and a wrong guess only costs one extra
 * admission.
 */
export function isSessionGateRejection(status: number): boolean {
  return SESSION_GATE_STATUSES.has(status)
}

async function postJson(
  deps: UpstreamDeps,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<{ ok: boolean; status: number; json: unknown }> {
  const url = `${deps.baseUrl}${path}`
  const response = await deps.fetchImpl(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${deps.token}`,
      'content-type': 'application/json',
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(deps.signal ? { signal: deps.signal } : {}),
  })
  const text = await response.text().catch(() => '')
  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    // Keep null; the caller only reads known fields.
  }
  if (!response.ok) {
    console.error(
      `[openai] ${path} answered ${response.status}: ${text.slice(0, 300)}`,
    )
  }
  return { ok: response.ok, status: response.status, json }
}

/** POST /api/v1/agent-runs (START): the run every completion is billed to. */
export async function startRun(
  deps: UpstreamDeps,
): Promise<string | undefined> {
  try {
    const { ok, json } = await postJson(deps, '/api/v1/agent-runs', {
      action: 'START',
      agentId: RUN_AGENT_ID,
      ancestorRunIds: [],
    }, {})
    if (!ok) return undefined
    const runId = (json as { runId?: unknown } | null)?.runId
    return typeof runId === 'string' && runId ? runId : undefined
  } catch (error) {
    if (!deps.signal?.aborted) {
      console.error('[openai] could not start an agent run:', error)
    }
    return undefined
  }
}

/** POST /api/v1/freebuff/session/admission: the free-mode session. */
export async function admitSession(
  deps: UpstreamDeps,
  model: string | undefined,
): Promise<string | undefined> {
  if (!model) return undefined
  try {
    const { ok, json } = await postJson(
      deps,
      FREEBUFF_SESSION_ADMISSION_PATH,
      undefined,
      {
        [FREEBUFF_MODEL_HEADER]: model,
        [FREEBUFF_WALLET_SPEND_LIMIT_HEADER]: 'session',
      },
    )
    if (!ok) return undefined
    const body = json as { status?: unknown; instanceId?: unknown } | null
    if (body?.status !== 'active') return undefined
    return typeof body.instanceId === 'string' && body.instanceId
      ? body.instanceId
      : undefined
  } catch (error) {
    if (!deps.signal?.aborted) {
      console.error('[openai] could not admit a Freebuff session:', error)
    }
    return undefined
  }
}

/** POST /api/v1/agent-runs (FINISH): closes the run this request opened. */
export async function finishRun(
  deps: UpstreamDeps,
  runId: string | undefined,
): Promise<void> {
  if (!runId) return
  try {
    await postJson(
      deps,
      '/api/v1/agent-runs',
      {
        action: 'FINISH',
        runId,
        status: 'completed',
        totalSteps: 1,
        directCredits: 0,
        totalCredits: 0,
        steps: [],
      },
      {},
    )
  } catch {
    // Accounting only: never fail a delivered completion over this.
  }
}

/**
 * Freebuff's gateway only serves completions from a client that holds its
 * model catalog: the catalog's fetch id and the device signature over each
 * request are what prove the client is current (`freebuffCatalogCompletionHeaders`).
 * Loaded once per process, before the first completion.
 */
let catalogLoad: Promise<void> | null = null

export function ensureCatalog(deps: UpstreamDeps): Promise<void> {
  catalogLoad ??= (async () => {
    try {
      const result = await fetchFreebuffModelCatalog(deps.token, {
        baseUrl: deps.baseUrl,
        fetchImpl: deps.fetchImpl,
      })
      if (result.kind === 'ok') applyFreebuffCatalog(result.catalog)
      else
        console.error(
          `[openai] model catalog unavailable (${result.kind}${result.status ? ` ${result.status}` : ''})`,
        )
    } catch (error) {
      console.error('[openai] model catalog failed:', error)
    }
  })()
  return catalogLoad
}

/** The catalog handle a model id is sent as, when the catalog has opened it. */
export function modelHandle(model: string | undefined): string | undefined {
  if (!model) return undefined
  return freebuffCatalogHandleFor(getFreebuffCatalog(), model)
}

/**
 * Headers a completion needs so the gateway treats it as the current Freebuff
 * client: the version gate, the gzip-recovery flag, and the catalog fetch id
 * with its device signature over this exact body.
 */
export async function completionHeaders(
  deps: UpstreamDeps,
  body: string,
): Promise<Record<string, string>> {
  const version = process.env.CODEBUFF_CLI_VERSION
  const catalogHeaders = await freebuffCatalogCompletionHeaders(deps.token, {
    method: 'POST',
    url: `${deps.baseUrl}/api/v1/chat/completions`,
    body,
  })
  return {
    ...(version ? { 'x-freebuff-client-version': version } : {}),
    [FREEBUFF_SSE_GZIP_RECOVERY_HEADER]: FREEBUFF_SSE_GZIP_RECOVERY_VALUE,
    ...catalogHeaders,
  }
}

/** Everything a completion needs from the backend before it can run. */
export async function beginCompletion(
  deps: UpstreamDeps,
  model: string | undefined,
  sessions: SessionCache,
): Promise<UpstreamContext> {
  const cached = sessions.get(model)
  const sessionModel = modelHandle(model) ?? model
  const [runId, admitted] = await Promise.all([
    startRun(deps),
    cached ? Promise.resolve(cached) : admitSession(deps, sessionModel),
  ])
  if (!cached && admitted && model) sessions.set(model, admitted)
  return { runId, instanceId: admitted }
}

/** Adds the run to a chat-completions body without clobbering the client's. */
export function applyContextToBody(
  parsed: Record<string, unknown>,
  context: UpstreamContext,
): void {
  if (!context.runId) return
  parsed.runId = context.runId

  const existing = parsed.codebuff_metadata
  const metadata =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {}
  parsed.codebuff_metadata = {
    ...metadata,
    run_id: context.runId,
    client_id:
      typeof metadata.client_id === 'string' && metadata.client_id
        ? metadata.client_id
        : randomUUID(),
  }
}
