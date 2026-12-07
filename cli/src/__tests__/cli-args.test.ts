import { describe, test, expect } from 'bun:test'

import { parseArgs } from '../cli-args'

describe('CLI Argument Parsing', () => {
  test('accepts login as a command, not an unexpected argument', () => {
    const result = parseArgs({
      argv: ['node', 'freebuff', 'login'],
      version: '1.0.0',
    })

    expect(result.command).toBe('login')
  })

  test('allows cwd before the login command', () => {
    const result = parseArgs({
      argv: ['node', 'freebuff', '--cwd', '/tmp', 'login'],
      version: '1.0.0',
    })

    expect(result.cwd).toBe('/tmp')
    expect(result.command).toBe('login')
  })

  test('allows cwd after the login command', () => {
    const result = parseArgs({
      argv: ['node', 'freebuff', 'login', '--cwd', '/tmp'],
      version: '1.0.0',
    })

    expect(result.cwd).toBe('/tmp')
    expect(result.command).toBe('login')
  })

  test('parses --trust-agents and defaults it to false', () => {
    expect(
      parseArgs({
        argv: ['node', 'freebuff', '--trust-agents'],
        version: '1.0.0',
      }).trustAgents,
    ).toBe(true)
    expect(
      parseArgs({
        argv: ['node', 'freebuff'],
        version: '1.0.0',
      }).trustAgents,
    ).toBe(false)
  })

  test('parses --acp and defaults it to false', () => {
    expect(
      parseArgs({ argv: ['node', 'freebuff', '--acp'], version: '1.0.0' })
        .acp,
    ).toBe(true)
    expect(
      parseArgs({ argv: ['node', 'freebuff'], version: '1.0.0' }).acp,
    ).toBe(false)
  })

  test('parses --serve with an optional port and host', () => {
    const defaults = parseArgs({
      argv: ['node', 'freebuff', '--serve'],
      version: '1.0.0',
    })
    expect(defaults.serve).toBe(true)
    expect(defaults.port).toBeUndefined()
    expect(defaults.host).toBeUndefined()

    const custom = parseArgs({
      argv: [
        'node',
        'freebuff',
        '--serve',
        '--port',
        '8787',
        '--host',
        '0.0.0.0',
      ],
      version: '1.0.0',
    })
    expect(custom.port).toBe(8787)
    expect(custom.host).toBe('0.0.0.0')
  })

  test('parses --continue with and without a conversation id', () => {
    const bare = parseArgs({
      argv: ['node', 'freebuff', '--continue'],
      version: '1.0.0',
    })
    expect(bare.continue).toBe(true)
    expect(bare.continueId).toBeNull()

    const withId = parseArgs({
      argv: ['node', 'freebuff', '--continue', 'abc123'],
      version: '1.0.0',
    })
    expect(withId.continue).toBe(true)
    expect(withId.continueId).toBe('abc123')
  })
})
