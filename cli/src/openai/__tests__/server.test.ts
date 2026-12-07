import { describe, expect, test } from 'bun:test'

import { listOpenAiModels } from '../models'
import { startOpenAiServer } from '../server'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const MODELS = listOpenAiModels(1_700_000_000_000)

type BackendCall = {
  url: string
  path: string
  headers: Record<string, string>
  body: any
}

/**
 * The Freebuff backend as this server sees it: it answers the agent-run and
 * session admission calls the completion gateway needs, and hands every
 * chat-completions call to the test.
 */
function fakeBackend(options: {
  completion?: (call: BackendCall) => Response
  runId?: string | null
  instanceId?: string | null
} = {}) {
  const calls: BackendCall[] = []
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input)
    const path = new URL(url).pathname
    const raw = init.body
    const call: BackendCall = {
      url,
      path,
      headers: init.headers ?? {},
      body: typeof raw === 'string' ? JSON.parse(raw) : raw,
    }
    calls.push(call)

    if (path === '/api/v1/agent-runs') {
      if (call.body?.action === 'FINISH') return json({ success: true })
      return options.runId === null
        ? json({ error: 'nope' }, 500)
        : json({ runId: options.runId ?? 'run-1', success: true })
    }
    if (path === '/api/v1/freebuff/session/admission') {
      return options.instanceId === null
        ? json({ error: 'nope' }, 500)
        : json({
            status: 'active',
            accessTier: 'full',
            instanceId: options.instanceId ?? 'instance-1',
            model: 'openai/gpt-6.1-sol',
          })
    }
    if (path === '/api/v1/chat/completions') {
      return (
        options.completion?.(call) ??
        json({ id: 'chatcmpl-1', choices: [] })
      )
    }
    return json({ error: `unexpected ${path}` }, 500)
  }) as unknown as typeof fetch

  const completions = () =>
    calls.filter((call) => call.path === '/api/v1/chat/completions')
  const finishes = () =>
    calls.filter(
      (call) =>
        call.path === '/api/v1/agent-runs' && call.body?.action === 'FINISH',
    )
  return { fetchImpl, calls, completions, finishes }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}

describe('OpenAI-compatible server', () => {
  test('lists every Freebuff model in the OpenAI shape', async () => {
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      resolveToken: () => 'token',
    })
    try {
      const response = await fetch(`${server.url}/models`)
      const body = (await response.json()) as {
        object: string
        data: Array<Record<string, unknown>>
      }

      expect(response.status).toBe(200)
      expect(body.object).toBe('list')
      expect(body.data.length).toBeGreaterThan(10)
      expect(body.data[0]).toMatchObject({ object: 'model', owned_by: 'freebuff' })
      expect(body.data.map((model) => model.id)).toContain('openai/gpt-6.1-sol')
    } finally {
      await server.close()
    }
  })

  test('serves one model and 404s an unknown one', async () => {
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      resolveToken: () => 'token',
    })
    try {
      const known = await fetch(`${server.url}/models/openai%2Fgpt-6.1-sol`)
      expect(known.status).toBe(200)
      expect(((await known.json()) as { id: string }).id).toBe('openai/gpt-6.1-sol')

      const unknown = await fetch(`${server.url}/models/nope`)
      expect(unknown.status).toBe(404)
    } finally {
      await server.close()
    }
  })

  test('forwards a completion with the local login and strips a freebuff/ prefix', async () => {
    const backend = fakeBackend()
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'local-token',
      fetchImpl: backend.fetchImpl,
    })
    try {
      const response = await fetch(`${server.url}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'freebuff/openai/gpt-6.1-sol',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })

      expect(response.status).toBe(200)
      const [completion] = backend.completions()
      expect(completion).toBeDefined()
      expect(completion!.url).toBe('https://api.test/api/v1/chat/completions')
      expect(completion!.headers.authorization).toBe('Bearer local-token')
      expect(completion!.body.model).toBe('openai/gpt-6.1-sol')
      expect(completion!.body.messages).toEqual([
        { role: 'user', content: 'hi' },
      ])
    } finally {
      await server.close()
    }
  })

  test('opens a run and a session so the backend accepts the completion', async () => {
    const backend = fakeBackend({ runId: 'run-abc', instanceId: 'instance-abc' })
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'token',
      fetchImpl: backend.fetchImpl,
    })
    try {
      await fetch(`${server.url}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-6.1-sol',
          messages: [{ role: 'user', content: 'hi' }],
          codebuff_metadata: { keep: 'me' },
        }),
      })

      expect(backend.calls.some((c) => c.body?.action === 'START')).toBe(true)
      const admission = backend.calls.find(
        (c) => c.path === '/api/v1/freebuff/session/admission',
      )
      expect(admission?.headers['x-freebuff-model']).toBe('openai/gpt-6.1-sol')
      expect(admission?.headers['x-freebuff-wallet-spend-limit']).toBe('session')

      const [completion] = backend.completions()
      expect(completion!.headers['x-freebuff-instance-id']).toBe('instance-abc')
      expect(completion!.headers['x-freebuff-model']).toBe('openai/gpt-6.1-sol')
      expect(completion!.body.runId).toBe('run-abc')
      expect(completion!.body.codebuff_metadata).toMatchObject({
        keep: 'me',
        run_id: 'run-abc',
      })
      expect(typeof completion!.body.codebuff_metadata.client_id).toBe('string')

      expect(await waitFor(() => backend.finishes().length === 1)).toBe(true)
      expect(backend.finishes()[0]!.body.runId).toBe('run-abc')
    } finally {
      await server.close()
    }
  })

  test('admits a session once per model', async () => {
    const backend = fakeBackend()
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'token',
      fetchImpl: backend.fetchImpl,
    })
    try {
      for (const content of ['one', 'two']) {
        await fetch(`${server.url}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'openai/gpt-6.1-sol',
            messages: [{ role: 'user', content }],
          }),
        })
      }
      const admissions = backend.calls.filter(
        (c) => c.path === '/api/v1/freebuff/session/admission',
      )
      expect(admissions).toHaveLength(1)
      // Every completion still gets its own run.
      const starts = backend.calls.filter((c) => c.body?.action === 'START')
      expect(starts).toHaveLength(2)
    } finally {
      await server.close()
    }
  })

  test('still forwards when the backend refuses a run or a session', async () => {
    const backend = fakeBackend({ runId: null, instanceId: null })
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'token',
      fetchImpl: backend.fetchImpl,
    })
    try {
      const response = await fetch(`${server.url}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'openai/gpt-6.1-sol', messages: [] }),
      })
      expect(response.status).toBe(200)
      const [completion] = backend.completions()
      expect(completion!.body.runId).toBeUndefined()
      expect(completion!.headers['x-freebuff-instance-id']).toBeUndefined()
    } finally {
      await server.close()
    }
  })

  test('prefers a real client key over the local login', async () => {
    let auth: string | undefined
    const backend = fakeBackend({
      completion: (call) => {
        auth = call.headers.authorization
        return json({ choices: [] })
      },
    })
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'local-token',
      fetchImpl: backend.fetchImpl,
    })
    try {
      await fetch(`${server.url}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer fb-user-key',
        },
        body: JSON.stringify({ model: 'openai/gpt-6.1-sol', messages: [] }),
      })
      expect(auth).toBe('Bearer fb-user-key')
    } finally {
      await server.close()
    }
  })

  test('answers 401 when no login and no client key exist', async () => {
    const backend = fakeBackend()
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      resolveToken: () => undefined,
      fetchImpl: backend.fetchImpl,
    })
    try {
      const response = await fetch(`${server.url}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer freebuff' },
        body: JSON.stringify({ model: 'openai/gpt-6.1-sol', messages: [] }),
      })
      const body = (await response.json()) as { error: { message: string } }

      expect(response.status).toBe(401)
      expect(body.error.message).toContain('not signed in')
      expect(backend.calls).toHaveLength(0)
    } finally {
      await server.close()
    }
  })

  test('streams SSE straight through', async () => {
    const chunks = ['data: {"choices":[]}\n\n', 'data: [DONE]\n\n']
    const backend = fakeBackend({
      completion: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(new TextEncoder().encode(chunk))
              }
              controller.close()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    })
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'token',
      fetchImpl: backend.fetchImpl,
    })
    try {
      const response = await fetch(`${server.url}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'openai/gpt-6.1-sol', stream: true, messages: [] }),
      })

      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(await response.text()).toBe(chunks.join(''))
    } finally {
      await server.close()
    }
  })

  test('forwards an upstream error status and message', async () => {
    const backend = fakeBackend({
      completion: () =>
        json({ error: 'This model is not available on your plan.' }, 402),
    })
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'token',
      fetchImpl: backend.fetchImpl,
    })
    try {
      const response = await fetch(`${server.url}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'openai/gpt-6.1-sol', messages: [] }),
      })
      const body = (await response.json()) as { error: { message: string } }

      expect(response.status).toBe(402)
      expect(body.error.message).toBe('This model is not available on your plan.')
    } finally {
      await server.close()
    }
  })
})
