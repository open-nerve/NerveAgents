// `nerveagents-edge run`：一直运行，收到信号才停
import { relative } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import pkg from '../../package.json' with { type: 'json' }
import { ConfigError, homeDir, loadConfig } from '../config/config.js'
import { runEdge } from '../edge.js'
import { codeOf, EdgeError } from '../errors.js'
import type { Fields } from '../log.js'
import { InstallationError, observeProgram } from '../service/installation.js'
import { acquireLock, AlreadyRunningError, waitForMaintenance } from '../service/lock.js'
import { rememberFailure, serviceLog } from '../service/logging.js'
import { guard } from '../store/files.js'
import { activateGeneration, prepareGeneration } from '../store/generation.js'
import { checkStopped } from '../service/systemd.js'
import { serveStatus, type LocalStatus } from '../service/status.js'

/** 返回退出码。这时可能还有卡住的目录检查，要用 `process.exit` 才退得出去 */
export async function run(stderr: (text: string) => void, confirmed = false): Promise<number> {
  const home = homeDir(process.env)
  const { log, diagnostics } = serviceLog(home, stderr)
  /** 后台服务会再启动它，没做完的由恢复来收拾。日志写不出去也要退出 */
  function crash(error: unknown): never {
    try {
      log.error('uncaught error', describeCrash(error))
    } finally {
      process.exit(1)
    }
  }
  process.on('uncaughtException', crash)
  const cancel = new AbortController()
  const { signal } = cancel
  const asked = new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
    let signals = 0
    const stop = (signal: string) => {
      if (++signals > 1) process.exit(1)
      log.info('stopping', { signal })
      cancel.abort()
    }
    process.on('SIGTERM', stop).on('SIGINT', stop)
  })

  let unlock
  try {
    unlock = await acquireLock(home)
  } catch (error) {
    stderr(
      error instanceof AlreadyRunningError
        ? 'nerveagents-edge is already running. Use nerveagents-edge status to see it.\n'
        : 'Cannot lock this installation. Check local socket support before starting it again.\n',
    )
    return 2
  }
  let edge: Awaited<ReturnType<typeof runEdge>> | undefined
  let close
  let maintenance
  let preparing = true
  let waiting: LocalStatus | undefined
  let sent = false
  let interrupted = false
  try {
    // 人工恢复不能等待另一条管理命令结束后再接手它的结果。
    if (confirmed) {
      maintenance = await guard('maintenance lock', () => acquireLock(home, 'manage'))
      await guard('user service', () => checkStopped(home))
    }
    // 本机状态通道不可用时，不能接到一半才被迫停止。
    try {
      close = await serveStatus(
        home,
        () => (edge ? { ...edge.status(), ...diagnostics(), version: pkg.version } : waiting),
        () => {
          // 与刚才的空闲检查在同一个事件回调内停止接活，不会再启动下一回合。
          cancel.abort()
          void edge?.stop()
        },
        {
          canStopStarting: () => preparing,
          replied(ok) {
            if (ok) sent = true
            else interrupted = true
          },
        },
      )
    } catch {
      const problem = 'Cannot provide local status. Check the run directory and its permissions'
      rememberFailure(home, problem)
      stderr(problem + ', then start it again.\n')
      return 2
    }
    const config = await loadConfig(home)
    const program = await guard('installed program', () =>
      observeProgram(home, fileURLToPath(import.meta.url), pkg.version, signal, confirmed),
    )
    const prepared = await prepareGeneration(home, config.machineId, signal, program)
    signal.throwIfAborted()
    waiting = {
      version: pkg.version,
      awaitingActivation: true,
      link: 'connecting',
      recovering: false,
      runningTurns: 0,
      waitingRecords: prepared.waitingRecords,
      damaged: { spool: 0, commands: 0, turns: 0 },
      problem: 'Waiting for the installation to finish. Recovery has not started.',
    }
    maintenance ??= await waitForMaintenance(home, signal)
    let generation
    try {
      signal.throwIfAborted()
      if (confirmed) await guard('user service', () => checkStopped(home))
      await guard('selected release', () => program.confirm(sent && !interrupted))
      if (!isDeepStrictEqual(config, await loadConfig(home)))
        throw new EdgeError(
          'storage_error',
          'The machine configuration changed while starting. Keep both directories and check the configuration before restarting.',
        )
      signal.throwIfAborted()
      // 从这里起不再接受空闲停止；已接受的停止在同一回调中撤销了 signal。
      preparing = false
      waiting = undefined
      generation = await activateGeneration(prepared)
    } finally {
      await maintenance()
      maintenance = undefined
    }
    signal.throwIfAborted()
    edge = await runEdge(config, { log, generation })
    log.info('started', { version: pkg.version })
    await asked
    await edge.stop()
    return 0
  } catch (error) {
    if (signal.aborted) return 0
    const reason = whyNotStarted(error, home)
    if (reason === undefined) crash(error)
    rememberFailure(home, reason)
    stderr(`nerveagents-edge cannot start: ${reason}, then start it again.\n`)
    return 2
  } finally {
    await maintenance?.()
    await close?.()
    await unlock()
  }
}

/** 给人看的：哪个文件，出了什么事，怎么办。不是这两种就是我们自己的错 */
function whyNotStarted(error: unknown, home: string): string | undefined {
  if (error instanceof Error && error.cause instanceof InstallationError) return error.cause.message
  const directory = process.env.NERVEAGENTS_HOME ? '$NERVEAGENTS_HOME' : '~/.nerveagents'
  if (error instanceof ConfigError) {
    return `${error.message}\nCorrect or create this file in ${directory}`
  }
  if (!(error instanceof Error) || codeOf(error) !== 'storage_error') return undefined
  const { path } = (error.cause ?? {}) as NodeJS.ErrnoException
  // 只给出本机存储里的相对位置，不把主目录、其他文件名写进服务日志。
  const name = typeof path === 'string' ? relative(home, path) : ''
  const file = /^machines(?:\/[\w.-]+){1,4}$/.test(name) ? name : 'machines'
  return (
    `${error.message}\nMake sure that this user can read and write ${directory}/${file} ` +
    'and that the disk is not full'
  )
}

const KIND = /^[A-Za-z_$][\w$]{0,63}$/
/** 堆栈里的一行位置：哪个文件的第几行第几个字 */
const POSITION = /^at (?:.* \()?(?:file:\/\/|node:|\/)(?:.*\/)?([\w.-]+:\d+:\d+)\)?$/

/** 只有错误的种类和出错的位置。说明里什么都可能有。抛出来的可能是任何东西，读它也可能出错 */
export function describeCrash(error: unknown): Fields {
  try {
    if (!(error instanceof Error)) return { error: typeof error, stack: undefined }
    const { name, message, stack } = error as Record<'name' | 'message' | 'stack', unknown>
    const kind = typeof name === 'string' && KIND.test(name) ? name : 'Error'
    if (typeof message !== 'string' || typeof stack !== 'string') {
      return { error: kind, stack: undefined }
    }
    // 开头是种类和说明，说明可能有好几行，也可能长得像位置。错误后来改过的话，这样去不干净，
    // 所以剩下的也只要真的是位置的
    const start = stack.indexOf(message)
    if (start < 0) return { error: kind, stack: undefined }
    const [, ...lines] = stack.slice(start + message.length).split('\n')
    const positions = lines.flatMap((line) => {
      const position = POSITION.exec(line.trim())?.[1]
      return position ? ['at ' + position] : []
    })
    return { error: kind, stack: positions.join(' | ') }
  } catch {
    return { error: 'unknown', stack: undefined }
  }
}
