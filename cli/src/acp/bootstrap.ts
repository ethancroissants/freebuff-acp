import fs from 'fs'
import os from 'os'
import path from 'path'

import { readAcpToken } from './token-store'

/**
 * Prepares the process to serve ACP.
 *
 * Freebuff is normally launched from a compiled binary that bakes the public
 * client configuration in at build time. When the ACP agent runs from a source
 * checkout next to the npm-installed official CLI, nothing has provided that
 * configuration yet, and the agent defaults to a different API host (which
 * the Freebuff backend rejects as an invalid API key). This module runs before
 * any module imports the validated env, so it can supply exactly the values
 * the official binary was built with.
 *
 * It also reserves stdout for the protocol: ACP is JSON-RPC over stdout, so
 * anything else written there corrupts the stream.
 */
let prepared = false

/**
 * Supplies the official build's client configuration and loads a saved
 * login. Shared by `--acp` and `--serve`.
 */
export function prepareFreebuffEnvironment(): void {
  if (prepared) return
  prepared = true

  const setDefault = (name: string, value: string) => {
    if (!process.env[name]) process.env[name] = value
  }

  // Values reported by the official binary's `--smoke-api-url`: it talks to
  // www.codebuff.com, not freebuff.com (the marketing site).
  setDefault('NEXT_PUBLIC_CB_ENVIRONMENT', 'prod')
  setDefault('NEXT_PUBLIC_CODEBUFF_APP_URL', 'https://www.codebuff.com')
  setDefault('NEXT_PUBLIC_FREEBUFF_APP_URL', 'https://freebuff.com')
  setDefault('NEXT_PUBLIC_SUPPORT_EMAIL', 'support@freebuff.com')
  setDefault('NEXT_PUBLIC_POSTHOG_API_KEY', 'local-build')
  setDefault('NEXT_PUBLIC_POSTHOG_HOST_URL', 'https://us.i.posthog.com')
  setDefault('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'local-build')
  setDefault(
    'NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL',
    'https://billing.stripe.com/p/login/test',
  )
  setDefault('NEXT_PUBLIC_WEB_PORT', '3000')

  // Share the official CLI's config, credentials and keychain entry. This is
  // the same resolution cli/src/utils/config-dir.ts uses, made explicit so a
  // dev-stack override cannot point ACP at a different installation's login.
  const environment =
    process.env.NEXT_PUBLIC_CB_ENVIRONMENT === 'prod'
      ? 'manicode'
      : `manicode-${process.env.NEXT_PUBLIC_CB_ENVIRONMENT}`
  setDefault(
    'FREEBUFF_CONFIG_DIR',
    path.join(os.homedir(), '.config', environment),
  )

  // A login performed through the ACP client is stored outside the official
  // binary's keychain item, which this runtime may not be allowed to read.
  if (!process.env.CODEBUFF_API_KEY) {
    const saved = readAcpToken()
    if (saved) process.env.CODEBUFF_API_KEY = saved.token
  }

  // Present ourselves as the installed Freebuff build, so version-gated
  // requests are accepted. The npm launcher writes this metadata file.
  if (!process.env.CODEBUFF_CLI_VERSION) {
    try {
      const metadata = JSON.parse(
        fs.readFileSync(
          path.join(
            process.env.FREEBUFF_CONFIG_DIR as string,
            'freebuff-metadata.json',
          ),
          'utf8',
        ),
      ) as { version?: unknown }
      if (typeof metadata.version === 'string' && metadata.version) {
        process.env.CODEBUFF_CLI_VERSION = metadata.version
      }
    } catch {
      // No installed official build (or unreadable metadata): keep default.
    }
  }
}

/** ACP owns stdout, so everything else must go to stderr. */
export function prepareAcpProcess(): void {
  prepareFreebuffEnvironment()

  console.log = (...args: unknown[]) => console.error(...args)
  console.info = (...args: unknown[]) => console.error(...args)
  console.debug = (...args: unknown[]) => console.error(...args)
}

const argv = process.argv.slice(2)
if (argv.includes('--acp')) {
  prepareAcpProcess()
} else if (argv.includes('--serve') || argv.includes('--openai')) {
  prepareFreebuffEnvironment()
}
