import fs from 'fs'
import os from 'os'
import path from 'path'

/**
 * A Freebuff login token saved as a file.
 *
 * The official binary keeps its token in the OS keychain item `freebuff-cli`.
 * That item belongs to the official executable: a different program (here, the
 * `bun` runtime) reading it is a different app and may be denied or prompted,
 * which leaves the local server signed out even though the terminal CLI is
 * signed in. This file is an owner-readable copy outside the keychain, so the
 * server can start from a login that the keychain refuses to hand over.
 */
const TOKEN_FILE_NAMES = ['freebuff-token.json', 'acp-token.json']
const CONFIG_DIR_NAME = 'manicode'

export type LocalStoredToken = {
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
 * Every place a token may have been written. An editor can launch the server
 * with a different HOME than the terminal, so the real account home is
 * searched too.
 */
export function localTokenDirs(): string[] {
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

export function readLocalToken(): LocalStoredToken | null {
  for (const dir of localTokenDirs()) {
    for (const name of TOKEN_FILE_NAMES) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(dir, name), 'utf8'),
        ) as Partial<LocalStoredToken>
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
  }
  return null
}
