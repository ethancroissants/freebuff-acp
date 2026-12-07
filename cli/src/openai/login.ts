import { runPlainLogin } from '../login/plain-login'
import { initAnalytics } from '../utils/analytics'

/**
 * `freebuff-openai --login`: a plain-text browser login that writes the same
 * credentials the official CLI uses, so the local API starts signed in.
 *
 * It exists because the server runs from a source checkout: the fork's own
 * `login` command cannot initialize there, and the official binary's keychain
 * entry may not be readable by the Bun runtime. Signing in from this process
 * stores the token where this process can read it (via `saveUserCredentials`).
 */
export async function runOpenAiLogin(): Promise<void> {
  try {
    initAnalytics()
  } catch {
    // Login must work before analytics is available too.
  }
  await runPlainLogin()
}
