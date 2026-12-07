import { mkdir, readFile, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'

import * as acp from '@agentclientprotocol/sdk'
import { getDefaultAgentDirs, getWebsiteUrl } from '@codebuff/sdk'

import { createAcpAgent } from './agent'
import { mapPrintModeEvent } from './events'
import { readAcpToken } from './token-store'
import { loadPackageVersion } from '../cli-args'
import { getProjectRoot, setProjectRoot } from '../project-files'
import {
  getTrustStorePath,
  isTruthyOptIn,
  resolveTrustedAgentDirs,
} from '../utils/agent-dir-trust'
import {
  getAuthToken,
  getAuthTokenDetails,
  getConfigDir,
  loadStoredAuthToken,
} from '../utils/auth'
import { setApiClientAuthToken } from '../utils/codebuff-api'
import {
  getCodebuffClient,
  resetCodebuffClient,
} from '../utils/codebuff-client'
import { tightenConfigDirMode } from '../utils/config-dir'
import { getCliEnv } from '../utils/env'
import { initializeAgentRegistry } from '../utils/local-agent-registry'
import { initializeSkillRegistry } from '../utils/skill-registry'

import type { AcpTurnRequest, AcpTurnResult, StoredAcpSession } from './agent'

const SESSION_DIR_NAME = 'acp-sessions'

function sessionFilePath(sessionId: string): string {
  const safe = /^[A-Za-z0-9._-]+$/.test(sessionId)
    ? sessionId
    : Buffer.from(sessionId).toString('hex')
  return path.join(getConfigDir(), SESSION_DIR_NAME, `${safe}.json`)
}

async function loadStoredSession(
  sessionId: string,
): Promise<StoredAcpSession | null> {
  try {
    const raw = await readFile(sessionFilePath(sessionId), 'utf8')
    const parsed = JSON.parse(raw) as StoredAcpSession
    return parsed && parsed.sessionId === sessionId ? parsed : null
  } catch {
    return null
  }
}

async function saveStoredSession(session: StoredAcpSession): Promise<void> {
  const file = sessionFilePath(session.sessionId)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify(session), { mode: 0o600 })
}

/** One NDJSON request/response per line, exactly as ACP expects on stdio. */
function stdioStream(): acp.Stream {
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      process.stdin.on('data', (chunk: Buffer | string) => {
        try {
          controller.enqueue(
            typeof chunk === 'string'
              ? new TextEncoder().encode(chunk)
              : new Uint8Array(chunk),
          )
        } catch {
          // The client closed the stream; nothing left to deliver.
        }
      })
      process.stdin.on('end', () => {
        try {
          controller.close()
        } catch {
          // Already closed.
        }
      })
      process.stdin.on('error', (error) => controller.error(error))
      process.stdin.resume()
    },
  })

  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      process.stdout.write(chunk)
    },
  })

  return acp.ndJsonStream(output, input)
}

/**
 * A login may finish in a separate `--login` process while this agent is
 * already connected. Pick that token up without requiring a restart.
 */
function refreshAcpToken(): void {
  if (process.env.CODEBUFF_API_KEY) return
  const saved = readAcpToken()
  if (!saved) return
  process.env.CODEBUFF_API_KEY = saved.token
  setApiClientAuthToken(saved.token)
  resetCodebuffClient()
}

function hasCredentials(): boolean {
  refreshAcpToken()
  return Boolean(getAuthTokenDetails().token)
}

function isAuthFailure(message: string, statusCode?: number): boolean {
  return (
    statusCode === 401 ||
    /invalid[ _-]?api[ _-]?key|unauthori[sz]ed|authentication (failed|required)/i.test(
      message,
    )
  )
}

/** An ACP error that tells the user how to fix rejected credentials. */
function authError(message: string): acp.RequestError {
  return new acp.RequestError(
    -32000,
    `${message}\n\nRun \`freebuff-acp --login\` in a terminal (or \`freebuff login\` for the official CLI), then retry.`,
  )
}

async function runFreebuffTurn({
  prompt,
  cwd,
  previousRun,
  signal,
  emit,
}: AcpTurnRequest): Promise<AcpTurnResult> {
  refreshAcpToken()
  if (!hasCredentials()) {
    throw new acp.RequestError(
      -32000,
      'Freebuff is not signed in. Run `freebuff-acp --login` in a terminal, then retry.',
    )
  }

  const client = await getCodebuffClient()
  if (!client) {
    throw new acp.RequestError(
      -32000,
      'Freebuff could not initialise its client. Run `freebuff login` and retry.',
    )
  }

  try {
    const runState = await client.run({
      agent: 'base',
      prompt,
      cwd,
      previousRun,
      signal,
      handleEvent: async (event) => {
        const update = mapPrintModeEvent(event)
        if (update) await emit(update)
      },
    })

    if (signal.aborted) {
      return { stopReason: 'cancelled', runState }
    }
    if (runState.output.type === 'error') {
      const message = runState.output.message
      if (isAuthFailure(message, runState.output.statusCode)) {
        throw authError(message)
      }
      throw new acp.RequestError(-32603, message)
    }
    return { stopReason: 'end_turn', runState }
  } catch (error) {
    if (signal.aborted) {
      return { stopReason: 'cancelled' }
    }
    if (error instanceof acp.RequestError) throw error
    const message =
      error instanceof Error ? error.message : 'Freebuff run failed.'
    if (isAuthFailure(message)) throw authError(message)
    throw new acp.RequestError(-32603, message)
  }
}

/**
 * Serves Freebuff as an ACP agent over stdio. stdout carries protocol frames
 * only; startup diagnostics and non-protocol logging go to stderr.
 */
export async function runAcpServer(options: {
  cwd?: string
  trustAgents?: boolean
}): Promise<void> {
  // stdout is the ACP transport from here on.
  process.on('uncaughtException', (error) => {
    console.error('[acp] uncaught exception:', error)
  })
  process.on('unhandledRejection', (error) => {
    console.error('[acp] unhandled rejection:', error)
  })
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    // A client that closed the pipe ends the session quietly.
    if (error.code === 'EPIPE') process.exit(0)
  })

  const cwd = path.resolve(options.cwd ?? process.cwd())
  process.chdir(cwd)
  setProjectRoot(cwd)
  tightenConfigDirMode()

  await loadStoredAuthToken()
  setApiClientAuthToken(getAuthToken())

  // Repository `.agents` code only loads when trusted, matching the TUI. In
  // ACP mode there is nobody to answer the trust prompt, so untrusted dirs are
  // skipped (or trusted with --trust-agents / CODEBUFF_TRUST_AGENT_DIRS).
  try {
    const { agentDirs, skippedDirs } = await resolveTrustedAgentDirs({
      candidateDirs: getDefaultAgentDirs(),
      homeAgentsDir: path.join(os.homedir(), '.agents'),
      interactive: false,
      trustAll:
        Boolean(options.trustAgents) ||
        isTruthyOptIn(getCliEnv().CODEBUFF_TRUST_AGENT_DIRS),
      storePath: getTrustStorePath(),
      prompt: async () => false,
      notify: (message) => console.error(`[acp] ${message}`),
    })
    if (skippedDirs.length > 0) {
      console.error(
        `[acp] Skipped untrusted .agents directories: ${skippedDirs.join(', ')} (use --trust-agents to load them)`,
      )
    }
    await initializeAgentRegistry({ agentDirs })
    await initializeSkillRegistry()
  } catch (error) {
    // A broken local agent must not take the protocol connection down; tools
    // still work with the built-in agent.
    console.error('[acp] agent/skill initialisation failed:', error)
  }

  console.error(
    `[acp] Freebuff ${loadPackageVersion()} (${process.argv[1] ?? 'entry'}) serving ${getProjectRoot()} via ${getWebsiteUrl()}`,
  )
  const credentials = getAuthTokenDetails()
  console.error(
    credentials.token
      ? `[acp] Using a Freebuff login (${credentials.source})`
      : '[acp] No Freebuff login found; run `freebuff-acp --login` before prompting',
  )

  const agent = createAcpAgent({
    version: loadPackageVersion(),
    isAuthenticated: hasCredentials,
    runTurn: runFreebuffTurn,
    loadStoredSession,
    saveStoredSession,
  })

  const connection = agent.connect(stdioStream())
  await connection.closed
}
