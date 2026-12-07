import fs from 'fs'
import path from 'path'

/**
 * The ACP agent's own login token.
 *
 * The official binary keeps its token in the OS keychain item `freebuff-cli`.
 * That item belongs to the official executable: on macOS a different program
 * (here, the `bun` runtime) reading it is a different app and may be denied or
 * prompted, which leaves an ACP session that starts inside an editor signed
 * out even though the terminal CLI is signed in.
 *
 * This file is ACP-only, owner-readable, and outside the keychain, so a login
 * performed from the ACP client keeps working when the agent is launched from
 * an editor. The official CLI's own login is untouched.
 */
const TOKEN_FILE_NAME = 'acp-token.json'

export type AcpStoredToken = {
  token: string
  email?: string
  savedAt: string
}

function configDir(): string {
  const configured = process.env.FREEBUFF_CONFIG_DIR
  if (configured) return configured
  throw new Error('FREEBUFF_CONFIG_DIR is not set')
}

export function acpTokenPath(): string {
  return path.join(configDir(), TOKEN_FILE_NAME)
}

export function readAcpToken(): AcpStoredToken | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(acpTokenPath(), 'utf8'),
    ) as Partial<AcpStoredToken>
    return typeof parsed.token === 'string' && parsed.token
      ? {
          token: parsed.token,
          email: typeof parsed.email === 'string' ? parsed.email : undefined,
          savedAt:
            typeof parsed.savedAt === 'string'
              ? parsed.savedAt
              : new Date(0).toISOString(),
        }
      : null
  } catch {
    return null
  }
}

export function saveAcpToken(token: string, email?: string): void {
  const dir = configDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = acpTokenPath()
  const body: AcpStoredToken = {
    token,
    ...(email ? { email } : {}),
    savedAt: new Date().toISOString(),
  }
  fs.writeFileSync(file, JSON.stringify(body, null, 2), { mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // Windows has no POSIX mode bits.
  }
}
