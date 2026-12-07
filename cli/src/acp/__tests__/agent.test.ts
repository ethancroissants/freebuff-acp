import * as acp from '@agentclientprotocol/sdk'
import { describe, expect, test } from 'bun:test'

import { createAcpAgent } from '../agent'

import type { AcpAgentDeps } from '../agent'

const CWD = process.cwd()

function testDeps(overrides: Partial<AcpAgentDeps> = {}): AcpAgentDeps {
  return {
    version: 'test',
    isAuthenticated: () => true,
    runTurn: async ({ emit }) => {
      await emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello from freebuff' },
      })
      return { stopReason: 'end_turn' }
    },
    ...overrides,
  }
}

describe('ACP agent', () => {
  test('initializes with capabilities and reports auth when signed out', async () => {
    const client = acp.client({ name: 'test' })
    const connection = client.connect(
      createAcpAgent(testDeps({ isAuthenticated: () => false })),
    )

    const response = await connection.agent.request(
      acp.methods.agent.initialize,
      { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} },
    )

    expect(response.protocolVersion).toBe(acp.PROTOCOL_VERSION)
    expect(response.agentCapabilities?.loadSession).toBe(true)
    expect(response.agentInfo?.name).toBe('freebuff')
    expect(response.authMethods?.[0]?.id).toBe('freebuff-login')
    connection.close()
  })

  test('offers a terminal login command when the client supports it', async () => {
    const connection = acp
      .client({ name: 'test' })
      .connect(createAcpAgent(testDeps({ isAuthenticated: () => false })))

    const response = await connection.agent.request(
      acp.methods.agent.initialize,
      {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { auth: { terminal: true } },
      },
    )

    expect(response.authMethods?.[0]).toMatchObject({
      type: 'terminal',
      id: 'freebuff-login',
      args: ['--login'],
    })
    connection.close()
  })

  test('does not advertise auth once signed in', async () => {
    const connection = acp
      .client({ name: 'test' })
      .connect(createAcpAgent(testDeps()))

    const response = await connection.agent.request(
      acp.methods.agent.initialize,
      { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} },
    )

    expect(response.authMethods).toBeUndefined()
    connection.close()
  })

  test('creates a session and streams a prompt turn', async () => {
    const updates: acp.SessionUpdate[] = []
    const client = acp
      .client({ name: 'test' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params.update)
      })
    const connection = client.connect(createAcpAgent(testDeps()))

    await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    const { sessionId } = await connection.agent.request(
      acp.methods.agent.session.new,
      { cwd: CWD, mcpServers: [] },
    )

    const response = await connection.agent.request(
      acp.methods.agent.session.prompt,
      {
        sessionId,
        prompt: [{ type: 'text', text: 'say hello' }],
      },
    )

    expect(response.stopReason).toBe('end_turn')
    expect(updates).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hello from freebuff' },
    })
    connection.close()
  })

  test('rejects a prompt for an unknown session', async () => {
    const connection = acp
      .client({ name: 'test' })
      .connect(createAcpAgent(testDeps()))

    await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    await expect(
      connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: 'missing',
        prompt: [{ type: 'text', text: 'hi' }],
      }),
    ).rejects.toMatchObject({ code: -32002 })
    connection.close()
  })

  test('loads a persisted session and replays its transcript', async () => {
    const updates: acp.SessionUpdate[] = []
    const connection = acp
      .client({ name: 'test' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params.update)
      })
      .connect(
        createAcpAgent(
          testDeps({
            loadStoredSession: async () => ({
              sessionId: 'persisted',
              cwd: CWD,
              transcript: [{ role: 'user', text: 'earlier message' }],
            }),
          }),
        ),
      )

    await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    await connection.agent.request(acp.methods.agent.session.load, {
      sessionId: 'persisted',
      cwd: CWD,
      mcpServers: [],
    })

    expect(updates).toContainEqual({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'earlier message' },
    })
    connection.close()
  })

  test('cancels a running turn', async () => {
    let started!: () => void
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    const client = acp.client({ name: 'test' })
    const connection = client.connect(
      createAcpAgent(
        testDeps({
          runTurn: ({ signal }) =>
            new Promise((resolve) => {
              started()
              signal.addEventListener('abort', () =>
                resolve({ stopReason: 'cancelled' }),
              )
            }),
        }),
      ),
    )

    await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    const { sessionId } = await connection.agent.request(
      acp.methods.agent.session.new,
      { cwd: CWD, mcpServers: [] },
    )

    const turn = connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: 'take your time' }],
    })
    await running
    await connection.agent.notify(acp.methods.agent.session.cancel, {
      sessionId,
    })

    expect((await turn).stopReason).toBe('cancelled')
    connection.close()
  })
})
