#!/usr/bin/env bun

// First import: in --acp mode stdout belongs to the protocol and the official
// binary's client configuration is supplied before the env schema loads.
import './acp/bootstrap'

import {
  isTerminalCommandBrokerInvocation,
  serveTerminalCommandBroker,
} from './utils/terminal-command-broker'

if (isTerminalCommandBrokerInvocation(process.argv)) {
  await serveTerminalCommandBroker()
} else if (
  process.argv.slice(2).includes('--serve') ||
  process.argv.slice(2).includes('--openai')
) {
  const { parseArgs } = await import('./cli-args')
  const { cwd, host, port } = parseArgs({
    argv: process.argv.filter((arg) => arg !== '--openai'),
  })
  try {
    const { runOpenAiServer } = await import('./openai/run')
    await runOpenAiServer({ cwd, host, port })
  } catch (error) {
    console.error('[openai] failed:', error)
    process.exitCode = 1
  }
} else if (process.argv.slice(2).includes('--acp')) {
  const { parseArgs } = await import('./cli-args')
  const wantsLogin = process.argv.slice(2).includes('--login')
  const wantsAuthStatus = process.argv.slice(2).includes('--auth-status')
  const { cwd, trustAgents } = parseArgs({
    argv: process.argv.filter(
      (arg) => arg !== '--login' && arg !== '--auth-status',
    ),
  })
  try {
    if (wantsAuthStatus) {
      const { printAuthStatus } = await import('./acp/status')
      printAuthStatus()
      process.exit(0)
    } else if (wantsLogin) {
      const { resolve } = await import('node:path')
      const { setProjectRoot } = await import('./project-files')
      setProjectRoot(resolve(cwd ?? process.cwd()))
      const { initAnalytics } = await import('./utils/analytics')
      try {
        initAnalytics()
      } catch {
        // Login must work before analytics is available too.
      }
      const { runAcpLogin } = await import('./acp/login')
      await runAcpLogin()
      process.exit(0)
    } else {
      const { runAcpServer } = await import('./acp/serve')
      await runAcpServer({ cwd, trustAgents })
    }
  } catch (error) {
    console.error('[acp] failed:', error)
    if (wantsLogin) process.exit(1)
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
