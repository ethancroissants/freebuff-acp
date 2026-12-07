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
    let seen: { url: string; headers: Record<string, string>; body: any } | null =
      null
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'local-token',
      fetchImpl: (async (input: any, init: any) => {
        seen = {
          url: String(input),
          headers: init.headers,
          body: JSON.parse(String(init.body)),
        }
        return json({ id: 'chatcmpl-1', choices: [] })
      }) as unknown as typeof fetch,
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
      expect(seen).not.toBeNull()
      expect(seen!.url).toBe('https://api.test/api/v1/chat/completions')
      expect(seen!.headers.authorization).toBe('Bearer local-token')
      expect(seen!.body.model).toBe('openai/gpt-6.1-sol')
      expect(seen!.body.messages).toEqual([{ role: 'user', content: 'hi' }])
    } finally {
      await server.close()
    }
  })

  test('prefers a real client key over the local login', async () => {
    let auth: string | undefined
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'local-token',
      fetchImpl: (async (_input: any, init: any) => {
        auth = init.headers.authorization
        return json({ choices: [] })
      }) as unknown as typeof fetch,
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
    let called = false
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      resolveToken: () => undefined,
      fetchImpl: (async () => {
        called = true
        return json({})
      }) as unknown as typeof fetch,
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
      expect(called).toBe(false)
    } finally {
      await server.close()
    }
  })

  test('streams SSE straight through', async () => {
    const chunks = ['data: {"choices":[]}\n\n', 'data: [DONE]\n\n']
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'token',
      fetchImpl: (async () =>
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
        )) as unknown as typeof fetch,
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
    const server = await startOpenAiServer({
      port: 0,
      models: MODELS,
      baseUrl: 'https://api.test',
      resolveToken: () => 'token',
      fetchImpl: (async () =>
        json({ error: 'This model is not available on your plan.' }, 402)) as unknown as typeof fetch,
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
