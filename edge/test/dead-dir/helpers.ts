import { execFile } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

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

/** 什么也不听、也不回答的进程，编号写进 `file`。测试没收拾好的话，过半分钟自己结束 */
export const deafCommand = (file: string) => [
  process.execPath,
  '-e',
  `process.on('SIGTERM', () => {})
   require('node:fs').writeFileSync(${JSON.stringify(file)}, String(process.pid))
   setTimeout(() => {}, 30_000)`,
]

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
