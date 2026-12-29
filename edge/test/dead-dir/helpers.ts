import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, vi } from 'vitest'

const PRELOAD = fileURLToPath(new URL('./preload.mjs', import.meta.url))
const SOURCE = fileURLToPath(new URL('../../src/checkdir-child.ts', import.meta.url))

/** 真的那个小进程，只是碰到 `dead` 会卡住 */
export const commandWithDeadDirs = (child = SOURCE) => [
  process.execPath,
  '--import',
  PRELOAD,
  child,
]

/** 在 `parent` 里放一个断了的网络盘，返回它的路径 */
export async function makeDeadDir(parent: string): Promise<string> {
  const path = join(parent, 'dead')
  await promisify(execFile)('mkfifo', [path])
  return path
}

/** 卡在它上面的进程，不管还在不在 */
export async function stuckOn(dead: string): Promise<number[]> {
  const names = await readdir(join(dead, '..'))
  return names.flatMap((name) => (/^dead\.\d+$/.test(name) ? [Number(name.slice(5))] : []))
}

/** 什么也不听、也不回答的进程，编号写进 `file`，用 `pidIn` 读。测试没收拾好的话，过半分钟自己结束 */
export const deafCommand = (file: string) => [
  process.execPath,
  '-e',
  `process.on('SIGTERM', () => {})
   require('node:fs').writeFileSync(${JSON.stringify(file)}, process.pid + '\\n')
   setTimeout(() => {}, 30_000)`,
]

/** 写完了才有换行。文件刚建好时是空的，当成 0 的话，信号会发给测试自己的整个进程组 */
export const pidIn = (file: string) =>
  vi.waitFor(async () => {
    const text = await readFile(file, 'utf8')
    expect(text).toMatch(/^[1-9]\d*\n$/)
    return Number(text)
  }, 5000)

/** 命令行里有 `mark` 才结束它：已经没了的，编号可能归了别人。读不到命令行的，包括 0，都不动 */
export async function endProcess(pid: number, mark: string): Promise<void> {
  const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
  if (command === '' || !command.includes(mark)) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // 刚好自己没了
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
