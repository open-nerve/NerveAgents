import { readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { processesOf } from '../../conformance/harness.js'

// 独立进程组里的命令也会继承本次剧本的环境。只结束目录和标记都对得上的本次子进程。
function ours(root: string, pid: number) {
  if (pid === process.pid) return false
  try {
    const cwd = readlinkSync(`/proc/${pid}/cwd`)
    if (cwd !== root && !cwd.startsWith(root + '/')) return false
    const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    return env.includes('FAKE_AGENT_STATE=' + join(root, 'state'))
  } catch {
    return false
  }
}

export function remaining(root: string) {
  return processesOf(root).filter(({ pid }) => ours(root, pid))
}

// 退出钩子不能等待异步操作。
export function stopRemaining(root: string) {
  const left = remaining(root)
  for (const { pid } of left) {
    if (!ours(root, pid)) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  return left.length
}
