// `nerveagents-edge run`：一直运行，收到信号才停
import { relative } from 'node:path'
import process from 'node:process'
import pkg from '../../package.json' with { type: 'json' }
import { ConfigError, homeDir, loadConfig } from '../config/config.js'
import { runEdge } from '../edge.js'
import { codeOf } from '../errors.js'
import { createLogger, type Fields } from '../log.js'

/** 返回退出码。这时可能还有卡住的目录检查，要用 `process.exit` 才退得出去 */
export async function run(stderr: (text: string) => void): Promise<number> {
  const log = createLogger(stderr)
  /** 后台服务会再启动它，没做完的由恢复来收拾。日志写不出去也要退出 */
  function crash(error: unknown): never {
    try {
      log.error('uncaught error', describeCrash(error))
    } finally {
      process.exit(1)
    }
  }
  process.on('uncaughtException', crash)
  const asked = new Promise<void>((resolve) => {
    let signals = 0
    const stop = (signal: string) => {
      if (++signals > 1) process.exit(1)
      log.info('stopping', { signal })
      resolve()
    }
    process.on('SIGTERM', stop).on('SIGINT', stop)
  })

  const home = homeDir(process.env)
  let edge
  try {
    edge = await runEdge(await loadConfig(home), { log })
  } catch (error) {
    const reason = whyNotStarted(error, home)
    if (reason === undefined) crash(error)
    stderr(`nerveagents-edge cannot start: ${reason}, then start it again.\n`)
    return 2
  }
  log.info('started', { version: pkg.version })
  // 机器被移除以后没有别的事在做，光等信号的话 Node 会自己退出
  const stay = setInterval(() => {}, 60 * 60_000)
  await asked
  clearInterval(stay)
  await edge.stop()
  return 0
}

/** 给人看的：哪个文件，出了什么事，怎么办。不是这两种就是我们自己的错 */
function whyNotStarted(error: unknown, home: string): string | undefined {
  const directory = process.env.NERVEAGENTS_HOME ? '$NERVEAGENTS_HOME' : '~/.nerveagents'
  if (error instanceof ConfigError) {
    return `${error.message}\nCorrect or create this file in ${directory}`
  }
  if (!(error instanceof Error) || codeOf(error) !== 'storage_error') return undefined
  const { path } = (error.cause ?? {}) as NodeJS.ErrnoException
  // 只给出本机存储里的相对位置，不把主目录、其他文件名写进服务日志。
  const name = typeof path === 'string' ? relative(home, path) : ''
  const file = /^machines(?:\/[\w.-]+){1,3}$/.test(name) ? name : 'machines'
  return (
    `${error.message}\nMake sure that this user can read and write ${directory}/${file} ` +
    'and that the disk is not full'
  )
}

const KIND = /^[A-Za-z_$][\w$]{0,63}$/
/** 堆栈里的一行位置：哪个文件的第几行第几个字 */
const POSITION = /^at (.* \()?(file:\/\/|node:|\/).*:\d+:\d+\)?$/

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
    const positions = lines.map((line) => line.trim()).filter((line) => POSITION.test(line))
    return { error: kind, stack: positions.join(' | ') }
  } catch {
    return { error: 'unknown', stack: undefined }
  }
}
