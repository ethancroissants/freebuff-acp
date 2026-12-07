#!/usr/bin/env bun

// First import: in --acp mode stdout belongs to the protocol, so redirect
// console output before any other module's top-level code can write there.
import './acp/stdout-guard'

import {
  isTerminalCommandBrokerInvocation,
  serveTerminalCommandBroker,
} from './utils/terminal-command-broker'

if (isTerminalCommandBrokerInvocation(process.argv)) {
  await serveTerminalCommandBroker()
} else if (process.argv.slice(2).includes('--acp')) {
  const { parseArgs } = await import('./cli-args')
  const { cwd, trustAgents } = parseArgs()
  const { runAcpServer } = await import('./acp/serve')
  try {
    await runAcpServer({ cwd, trustAgents })
  } catch (error) {
    console.error('[acp] server failed:', error)
    process.exitCode = 1
  }
} else if (
  process.argv.slice(2).includes('/import') &&
  (await import('./cli-args')).parseArgs().command === '/import'
) {
  // The same local setup flow is available to a new installation before the chat login gate.
  try {
    const { runTerminalSetupImport } = await import('./commands/setup-import')
    process.stdout.write((await runTerminalSetupImport()) + '\n')
  } catch {
    process.stderr.write('Import was interrupted. Run freebuff /import again to check remaining items.\n')
    process.exitCode = 1
  }
} else {
  await import('./index')
}
