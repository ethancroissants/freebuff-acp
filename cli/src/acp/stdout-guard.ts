/**
 * ACP speaks JSON-RPC over stdout (see serve.ts). Anything else written to
 * stdout — a stray `console.log`, a diagnostic from a dependency — corrupts the
 * message stream. In `--acp` mode every console method therefore goes to
 * stderr; stdout stays reserved for protocol frames.
 *
 * This module is imported first by entry.ts so the redirect applies before any
 * other module's top-level logging runs.
 */
let stdoutReserved = false

export function reserveStdoutForAcp(): void {
  if (stdoutReserved) return
  stdoutReserved = true
  console.log = (...args: unknown[]) => console.error(...args)
  console.info = (...args: unknown[]) => console.error(...args)
  console.debug = (...args: unknown[]) => console.error(...args)
  // `console.warn` and `console.error` already write to stderr.
}

if (process.argv.slice(2).includes('--acp')) {
  reserveStdoutForAcp()
}
