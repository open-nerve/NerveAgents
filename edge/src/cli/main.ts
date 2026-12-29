import { PROTOCOL_VERSION } from '@nerveagents/protocol'
import pkg from '../../package.json' with { type: 'json' }
import { run } from './run.js'

export type CliIO = {
  stdout(s: string): void
  stderr(s: string): void
}

const usage = `Usage: nerveagents-edge [command]

Commands:
  run          Connect this machine to the center, until a signal comes

Options:
  --version    Print the version and exit
`

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  const [command] = argv
  if (command === undefined) {
    io.stdout(usage)
    return 0
  }
  if (command === '--version') {
    io.stdout(`${pkg.version} (protocol ${PROTOCOL_VERSION})\n`)
    return 0
  }
  if (command === 'run') return run(io.stderr)
  io.stderr(`unknown command: ${command}\n\n${usage}`)
  return 2
}
