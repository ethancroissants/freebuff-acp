import fs from 'fs'
import os from 'os'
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
const CONFIG_DIR_NAME = 'manicode'

export type AcpStoredToken = {
  token: string
  email?: string
  savedAt: string
}

function homeFromPasswordDatabase(): string | null {
  try {
    const home = os.userInfo().homedir
    return home || null
  } catch {
    return null
  }
}

function defaultConfigDir(home: string): string {
  return path.join(home, '.config', CONFIG_DIR_NAME)
}

/**
 * Every place a token may have been written. An editor can launch the agent
 * with a different HOME than the terminal used for `--login`, so the real
 * account home is searched too.
 */
export function acpTokenDirs(): string[] {
  const dirs: string[] = []
  const add = (dir: string | null | undefined) => {
    if (dir && !dirs.includes(dir)) dirs.push(dir)
  }

  add(process.env.FREEBUFF_CONFIG_DIR)
  if (process.env.HOME) add(defaultConfigDir(process.env.HOME))
  const accountHome = homeFromPasswordDatabase()
  if (accountHome) add(defaultConfigDir(accountHome))
  return dirs
}

export function acpTokenPath(): string {
  return path.join(acpTokenDirs()[0] ?? defaultConfigDir(os.homedir()), TOKEN_FILE_NAME)
}

export function readAcpToken(): AcpStoredToken | null {
  for (const dir of acpTokenDirs()) {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(path.join(dir, TOKEN_FILE_NAME), 'utf8'),
      ) as Partial<AcpStoredToken>
      if (typeof parsed.token === 'string' && parsed.token) {
        return {
          token: parsed.token,
          email: typeof parsed.email === 'string' ? parsed.email : undefined,
          savedAt:
            typeof parsed.savedAt === 'string'
              ? parsed.savedAt
              : new Date(0).toISOString(),
        }
      }
    } catch {
      // Try the next location.
    }
  }
  return null
}

export function saveAcpToken(token: string, email?: string): void {
  const body: AcpStoredToken = {
    token,
    ...(email ? { email } : {}),
    savedAt: new Date().toISOString(),
  }
  const serialized = JSON.stringify(body, null, 2)
  const written: string[] = []
  for (const dir of acpTokenDirs()) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = path.join(dir, TOKEN_FILE_NAME)
      fs.writeFileSync(file, serialized, { mode: 0o600 })
      try {
        fs.chmodSync(file, 0o600)
      } catch {
        // Windows has no POSIX mode bits.
      }
      written.push(file)
    } catch {
      // Another location may still work.
    }
  }
  if (written.length === 0) {
    throw new Error('Could not save the ACP login token (no writable config directory).')
  }
}
