import { randomUUID } from 'crypto'

import * as acp from '@agentclientprotocol/sdk'

import { promptBlocksToText } from './events'

import type { RunState } from '@codebuff/sdk'

/** A persisted conversation, enough to resume a turn and repaint a client. */
export type StoredAcpSession = {
  sessionId: string
  cwd: string
  previousRun?: RunState
  transcript: Array<{ role: 'user' | 'assistant'; text: string }>
}

type AcpSession = StoredAcpSession & {
  running: boolean
  abort?: AbortController
}

export type AcpTurnRequest = {
  sessionId: string
  cwd: string
  prompt: string
  previousRun?: RunState
  signal: AbortSignal
  /** Streams one ACP update for this session to the connected client. */
  emit: (update: acp.SessionUpdate) => Promise<void>
}

export type AcpTurnResult = {
  stopReason: acp.StopReason
  /** The run state to continue from on the next prompt. */
  runState?: RunState
}

export type AcpAgentDeps = {
  version: string
  /** Whether Freebuff has usable credentials for prompts. */
  isAuthenticated: () => boolean
  /** Runs one turn with Freebuff's agent, streaming updates through `emit`. */
  runTurn: (request: AcpTurnRequest) => Promise<AcpTurnResult>
  /** Restores a persisted session for `session/load`. */
  loadStoredSession?: (sessionId: string) => Promise<StoredAcpSession | null>
  /** Persists a session after a completed or cancelled turn. */
  saveStoredSession?: (session: StoredAcpSession) => Promise<void>
}

function resolveCwd(cwd: string): string {
  if (cwd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(cwd)) {
    return cwd
  }
  throw new acp.RequestError(-32602, `cwd must be absolute: ${cwd}`)
}

function persisted(session: AcpSession): StoredAcpSession {
  return {
    sessionId: session.sessionId,
    cwd: session.cwd,
    previousRun: session.previousRun,
    transcript: session.transcript,
  }
}

/**
 * Builds the ACP agent app. Transport and Freebuff execution are injected so
 * the protocol layer can be exercised without signing in or running a model.
 */
export function createAcpAgent(deps: AcpAgentDeps): acp.AgentApp {
  const sessions = new Map<string, AcpSession>()

  const app = acp
    .agent({ name: 'freebuff' })
    .onRequest(acp.methods.agent.initialize, ({ params }) => {
      const authenticated = deps.isAuthenticated()
      const terminalAuth =
        params.clientCapabilities?.auth?.terminal === true
      const authMethods: acp.AuthMethod[] = terminalAuth
        ? [
            {
              type: 'terminal',
              id: 'freebuff-login',
              name: 'Sign in to Freebuff',
              description:
                'Runs `freebuff-acp --login` in a terminal and waits for the browser sign-in.',
              args: ['--login'],
            },
          ]
        : [
            {
              id: 'freebuff-login',
              name: 'Sign in with Freebuff',
              description:
                'Run `freebuff-acp --login` in a terminal, then start a new ACP session.',
            },
          ]
      return {
        // The SDK's protocol version is the one this server speaks; a client
        // that cannot speak it disconnects on its own.
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: false,
            audio: false,
            embeddedContext: true,
          },
        },
        agentInfo: {
          name: 'freebuff',
          title: 'Freebuff',
          version: deps.version,
        },
        ...(authenticated ? {} : { authMethods }),
        _meta: { protocolVersion: params.protocolVersion },
      }
    })
    .onRequest(acp.methods.agent.authenticate, () => {
      if (!deps.isAuthenticated()) {
        throw new acp.RequestError(
          -32000,
          'Freebuff is not signed in. Run `freebuff-acp --login` in a terminal, then retry.',
        )
      }
      return {}
    })
    .onRequest(acp.methods.agent.session.new, ({ params }) => {
      const cwd = resolveCwd(params.cwd)
      const sessionId = randomUUID()
      sessions.set(sessionId, {
        sessionId,
        cwd,
        transcript: [],
        running: false,
      })
      return { sessionId }
    })
    .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
      const cwd = resolveCwd(params.cwd)
      const stored =
        sessions.get(params.sessionId) ??
        (await deps.loadStoredSession?.(params.sessionId))
      if (!stored) {
        throw new acp.RequestError(
          -32002,
          `Unknown session: ${params.sessionId}`,
        )
      }
      const session: AcpSession = {
        sessionId: stored.sessionId,
        cwd,
        previousRun: stored.previousRun,
        transcript: [...stored.transcript],
        running: false,
      }
      sessions.set(session.sessionId, session)

      // ACP asks the agent to replay the conversation so the client can show
      // what was already said.
      for (const entry of session.transcript) {
        await client.notify(acp.methods.client.session.update, {
          sessionId: session.sessionId,
          update: {
            sessionUpdate:
              entry.role === 'user'
                ? 'user_message_chunk'
                : 'agent_message_chunk',
            content: { type: 'text', text: entry.text },
          },
        })
      }
      return {}
    })
    .onRequest(acp.methods.agent.session.prompt, async ({ params, client, signal }) => {
      const session = sessions.get(params.sessionId)
      if (!session) {
        throw new acp.RequestError(
          -32002,
          `Unknown session: ${params.sessionId}`,
        )
      }
      if (session.running) {
        throw new acp.RequestError(
          -32603,
          'This session is already processing a prompt.',
        )
      }

      const prompt = promptBlocksToText(params.prompt)
      if (!prompt) {
        throw new acp.RequestError(
          -32602,
          'Prompt contained no supported content (text or resource).',
        )
      }
      if (!deps.isAuthenticated()) {
        throw new acp.RequestError(
          -32000,
          'Freebuff is not signed in. Run `freebuff login` in a terminal, then retry.',
        )
      }

      const controller = new AbortController()
      const onRequestAbort = () => controller.abort(signal.reason)
      signal.addEventListener('abort', onRequestAbort, { once: true })
      session.running = true
      session.abort = controller
      session.transcript.push({ role: 'user', text: prompt })

      let assistantText = ''
      const emit = async (update: acp.SessionUpdate) => {
        if (
          update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text'
        ) {
          assistantText += update.content.text
        }
        await client.notify(acp.methods.client.session.update, {
          sessionId: session.sessionId,
          update,
        })
      }

      let result: AcpTurnResult
      try {
        result = await deps.runTurn({
          sessionId: session.sessionId,
          cwd: session.cwd,
          prompt,
          previousRun: session.previousRun,
          signal: controller.signal,
          emit,
        })
      } finally {
        signal.removeEventListener('abort', onRequestAbort)
        session.running = false
        session.abort = undefined
      }

      if (assistantText) {
        session.transcript.push({ role: 'assistant', text: assistantText })
      }
      if (result.runState) {
        session.previousRun = result.runState
      }
      session.transcript = session.transcript.slice(-200)
      await deps.saveStoredSession?.(persisted(session))?.catch(() => {})

      return { stopReason: result.stopReason }
    })
    .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
      sessions.get(params.sessionId)?.abort?.abort(
        new acp.RequestError(-32800, 'Cancelled by the client'),
      )
    })

  return app
}
