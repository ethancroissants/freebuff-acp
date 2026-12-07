import fs from 'fs'
import os from 'os'
import path from 'path'

import { getWebsiteUrl } from '@codebuff/sdk'

import { loadPackageVersion } from '../cli-args'
import { getAuthTokenDetails, getCredentialsPath } from '../utils/auth'
import { acpTokenDirs, acpTokenPath } from './token-store'

/** `freebuff-acp --auth-status`: explains what the ACP process can see. */
export function printAuthStatus(): void {
  const out = (line: string) => process.stdout.write(`${line}\n`)
  let accountHome = '(unavailable)'
  try {
    accountHome = os.userInfo().homedir
  } catch {
    // No passwd entry in this environment.
  }

  out('Freebuff ACP auth status')
  out(`  entry:          ${process.argv[1] ?? '(unknown)'}`)
  out(`  version:        ${loadPackageVersion()}`)
  out(`  platform:       ${process.platform} ${process.arch}`)
  out(`  bun:            ${process.versions.bun ?? '(not bun)'}`)
  out(`  HOME:           ${process.env.HOME ?? '(unset)'}`)
  out(`  account home:   ${accountHome}`)
  out(`  config dir:     ${process.env.FREEBUFF_CONFIG_DIR ?? '(unset)'}`)
  out(`  backend:        ${getWebsiteUrl()}`)

  out('')
  out(`Official credentials: ${getCredentialsPath()}`)
  out(
    `  file exists:    ${fs.existsSync(getCredentialsPath()) ? 'yes' : 'no'}`,
  )

  out('')
  out('ACP token locations:')
  for (const dir of acpTokenDirs()) {
    const file = path.join(dir, 'acp-token.json')
    out(`  ${file} ${fs.existsSync(file) ? '(found)' : '(missing)'}`)
  }

  const details = getAuthTokenDetails()
  out('')
  out(`Signed in: ${details.token ? `yes (${details.source})` : 'no'}`)
  out(`Primary token path: ${acpTokenPath()}`)
}
