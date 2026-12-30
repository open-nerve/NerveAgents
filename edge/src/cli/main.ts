import { fileURLToPath } from 'node:url'
import { PROTOCOL_VERSION } from '@nerveagents/protocol'
import pkg from '../../package.json' with { type: 'json' }
import { codexProfile } from '../agents/codex.js'
import { homeDir } from '../config/config.js'
import {
  InstallationError,
  installInitial,
  verifyHome,
  withMaintenance,
} from '../service/installation.js'
import { EnrollmentError, registerMachine, type Enrollment } from './enroll.js'
import { installService } from './install-service.js'
import { logs } from './logs.js'
import { run } from './run.js'
import { status } from './status.js'
import { uninstall } from './uninstall.js'
import { upgrade } from './upgrade.js'

export type CliIO = {
  stdout(s: string): void
  stderr(s: string): void
}

const usage = `Usage: nerveagents-edge [command]

Commands:
  enroll --server=URL --code=CODE [--insecure]
               Connect this machine for the first time. HTTP requires --insecure.
  install-service
               Enable the user service after enrollment
  run          Run until stopped
  run --confirm-upgrade
               With the service stopped and the old release retired, confirm the selected
               program and convert the verified original machine directory, then run.
  status       Show the current connection, Codex and any local problems
  logs         Show recent service logs
  upgrade [--yes]
               Install the version from the center. --yes allows interrupting active turns.
  upgrade --manual --yes
               For an enrolled machine without a user service. Stop the program first.
               Install the center's matching release and convert the original data offline.
  uninstall    Remove the service and local NerveAgents data

Options:
  --help       Print this help and exit
  --version    Print the version and exit
`

function parseEnrollment(args: string[]): Enrollment | undefined {
  let server: string | undefined
  let code: string | undefined
  let insecure = false
  for (const arg of args) {
    if (!insecure && arg === '--insecure') insecure = true
    else if (server === undefined && arg.startsWith('--server=')) server = arg.slice(9)
    else if (code === undefined && arg.startsWith('--code=')) code = arg.slice(7)
    else return
  }
  if (server && code && !/\s/.test(server + code)) return { server, code, insecure }
}

function invalid(io: CliIO, message: string) {
  // An unexpected argument could be an enrollment code. Do not repeat it.
  io.stderr(message + '\n\n' + usage)
  return 2
}

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  const [command, ...args] = argv
  const badArgs = () => invalid(io, 'Invalid arguments.')
  if (command !== 'enroll' && command !== 'upgrade' && command !== 'run' && args.length)
    return badArgs()
  try {
    switch (command) {
      case undefined:
      case '--help':
        io.stdout(usage)
        return 0
      case '--version':
        io.stdout(`${pkg.version} (protocol ${PROTOCOL_VERSION})\n`)
        return 0
      case 'run':
        if (args.length && (args.length !== 1 || args[0] !== '--confirm-upgrade')) return badArgs()
        return await run(io.stderr, args.length === 1)
      case 'enroll': {
        const options = parseEnrollment(args)
        if (!options) return badArgs()
        if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 22) {
          io.stderr('NerveAgents requires Linux and Node.js 22 or later.\n')
          return 2
        }
        const home = homeDir(process.env)
        const source = fileURLToPath(new URL('../', import.meta.url))
        await withMaintenance(home, () =>
          registerMachine(home, options, codexProfile({}), (action) =>
            action === 'verify' ? verifyHome(home) : installInitial(home, source),
          ),
        )
        io.stdout('Machine enrolled. Run nerveagents-edge install-service to start the service.\n')
        return 0
      }
      case 'install-service':
        return await installService(io)
      case 'status':
        return await status(io)
      case 'logs':
        return await logs(io)
      case 'upgrade':
        if (args.length === 2 && args.includes('--yes') && args.includes('--manual'))
          return await upgrade(io, true, true)
        if (args.length && (args.length !== 1 || args[0] !== '--yes')) return badArgs()
        return await upgrade(io, args.length === 1)
      case 'uninstall':
        return await uninstall(io)
      default:
        return invalid(io, 'unknown command')
    }
  } catch (error) {
    if (error instanceof EnrollmentError || error instanceof InstallationError) {
      io.stderr(error.message + '\n')
      return 2
    }
    io.stderr(
      'The command could not finish. Check disk space, access to the installation and service logs.\n',
    )
    return 1
  }
}
