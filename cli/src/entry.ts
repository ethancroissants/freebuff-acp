#!/usr/bin/env bun

// First import: in --serve mode the official binary's client configuration is
// supplied before the env schema loads.
import './openai/bootstrap'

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
  const rawArgs = process.argv.slice(2)
  if (rawArgs.includes('--login')) {
    const { runOpenAiLogin } = await import('./openai/login')
    try {
      await runOpenAiLogin()
    } catch (error) {
      console.error('[openai] login failed:', error)
      process.exitCode = 1
    }
  } else {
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
