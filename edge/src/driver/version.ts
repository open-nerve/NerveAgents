// CLI 的版本：问它、读出来、比大小
import { spawn, type ChildProcess } from 'node:child_process'
import process from 'node:process'
import { EdgeError } from '../errors.js'
import type { AgentProfile } from './types.js'

const OUTPUT_LIMIT = 64 * 1024
export const VERSION_TIMEOUT_MS = 5000

export type CliState = { installed: false } | { installed: true; version?: string }

/** 输出里第一个三段数字的版本号；`1.5s`、IP 地址这些不算 */
export function parseVersion(output: string): string | undefined {
  return /(?<![\d.])\d+\.\d+\.\d+(?!\.?\d)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?/.exec(output)?.[0]
}

/** 数字按大小比，文字按字典序比，数字排在文字前面 */
function compareParts(a: string, b: string): -1 | 0 | 1 {
  const [x, y] = [/^\d+$/.test(a), /^\d+$/.test(b)]
  if (x !== y) return x ? -1 : 1
  const [left, right] = x ? [Number(a), Number(b)] : [a, b]
  return left < right ? -1 : left > right ? 1 : 0
}

/** 按语义化版本的先后：预发布版本小于正式版本，`+` 后面的不算 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const split = (version: string) => {
    const [, core = '', pre] = /^([^-+]*)(?:-([^+]*))?/.exec(version) ?? []
    return { core: core.split('.'), pre: pre?.split('.') }
  }
  const [left, right] = [split(a), split(b)]
  for (let i = 0; i < Math.max(left.core.length, right.core.length); i++) {
    const order = compareParts(left.core[i] ?? '0', right.core[i] ?? '0')
    if (order !== 0) return order
  }
  if (!left.pre || !right.pre) return left.pre ? -1 : right.pre ? 1 : 0
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const order = compareParts(left.pre[i]!, right.pre[i]!)
    if (order !== 0) return order
  }
  return Math.sign(left.pre.length - right.pre.length) as -1 | 0 | 1
}

/** 起不来的这几种原因说明机器上没有能用的这个程序 */
const NOT_THERE = ['ENOENT', 'ENOTDIR', 'EACCES']

/** 运行 `<cli> --version`。超时、出错、输出太多都只算读不出版本 */
export function readCli(profile: AgentProfile, timeoutMs: number): Promise<CliState> {
  const unreadable: CliState = { installed: true }
  const failed = (error: unknown): CliState => {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    return NOT_THERE.includes(code) ? { installed: false } : unreadable
  }
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(profile.cliPath, ['--version'], {
        env: { ...process.env, ...profile.env },
        // 单独一个进程组，超时时连它起的进程一起结束
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch (error) {
      resolve(failed(error))
      return
    }
    let output = ''
    let broken = false
    const giveUp = () => {
      broken = true
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // 已经没了
      }
      // 脱离了进程组的后代可能还占着管道
      child.stdout?.destroy()
    }
    const timer = setTimeout(giveUp, timeoutMs)
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      if (output.length > OUTPUT_LIMIT) giveUp()
    })
    child.on('error', (error) => {
      if (child.pid !== undefined) return
      clearTimeout(timer)
      resolve(failed(error))
    })
    child.on('close', (code) => {
      if (child.pid === undefined) return
      clearTimeout(timer)
      const version = broken || code !== 0 ? undefined : parseVersion(output)
      resolve(version === undefined ? unreadable : { installed: true, version })
    })
  })
}

export function isTooOld(cli: CliState, profile: AgentProfile): boolean {
  return (
    cli.installed &&
    cli.version !== undefined &&
    compareVersions(cli.version, profile.minCliVersion) < 0
  )
}

/** 启动适配器之前的检查。读不出版本的照常放行 */
export async function checkCli(profile: AgentProfile, timeoutMs: number): Promise<void> {
  const cli = await readCli(profile, timeoutMs)
  if (!cli.installed) {
    throw new EdgeError('agent_not_installed', 'the agent CLI is not installed')
  }
  if (isTooOld(cli, profile)) {
    throw new EdgeError(
      'agent_version_too_old',
      `the agent CLI is version ${cli.version}, at least ${profile.minCliVersion} is needed`,
    )
  }
}
