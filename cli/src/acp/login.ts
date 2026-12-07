import { randomUUID } from 'crypto'

import { generateLoginUrl, pollLoginStatus } from '../login/login-flow'
import { LOGIN_WEBSITE_URL } from '../login/constants'
import { trackEvent } from '../utils/analytics'
import { getFingerprintId } from '../utils/fingerprint'
import { logger } from '../utils/logger'
import { saveAcpToken } from './token-store'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function write(line: string): void {
  // In --acp mode console output is redirected to stderr; either way this is
  // the interactive login surface, not protocol output.
  process.stderr.write(`${line}\n`)
}

/**
 * Interactive login for the ACP agent. Stores its token separately from the
 * official CLI's keychain entry (see token-store.ts) so the agent can reuse
 * it when launched from an editor.
 *
 * Invoked by `freebuff-acp --login`, which an ACP client can run as its
 * terminal authentication method.
 */
export async function runAcpLogin(): Promise<void> {
  const fingerprintId = await getFingerprintId()

  write('')
  write('Freebuff login for the ACP agent')
  write('')
  write('Generating login URL...')

  const loginData = await generateLoginUrl(
    { logger, trackEvent },
    {
      baseUrl: LOGIN_WEBSITE_URL,
      fingerprintId,
      via: 'plain_command',
      cliFlowId: randomUUID(),
    },
  )

  write('')
  write('Open this URL in your browser to sign in:')
  write('')
  write(loginData.loginUrl)
  write('')
  write('Waiting for login...')

  const result = await pollLoginStatus(
    { sleep, logger, trackEvent },
    {
      baseUrl: LOGIN_WEBSITE_URL,
      fingerprintId,
      fingerprintHash: loginData.fingerprintHash,
      expiresAt: loginData.expiresAt,
      via: 'plain_command',
    },
  )

  if (result.status !== 'success') {
    throw new Error(
      result.status === 'timeout'
        ? 'Login timed out. Run `freebuff-acp --login` again.'
        : 'Login was cancelled. Run `freebuff-acp --login` again.',
    )
  }

  const user = result.user as {
    authToken?: unknown
    email?: unknown
    name?: unknown
  }
  if (typeof user.authToken !== 'string' || !user.authToken) {
    throw new Error('Login succeeded but returned no token. Please try again.')
  }

  saveAcpToken(
    user.authToken,
    typeof user.email === 'string' ? user.email : undefined,
  )

  write('')
  write(
    typeof user.email === 'string'
      ? `Signed in as ${user.email}. The ACP agent is ready.`
      : 'Signed in. The ACP agent is ready.',
  )
}
