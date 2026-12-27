// 适配器进程：单独一个进程组，经标准输入输出说话
import { spawn } from 'node:child_process'
import process from 'node:process'
import { Readable, Writable } from 'node:stream'
import { ndJsonStream, type Stream } from '@agentclientprotocol/sdk'

// 关掉输入之后等适配器自己退出这么久，让它把会话存好
const EXIT_GRACE_MS = 2000

export interface AdapterProcess {
  readonly stream: Stream
  /** 进程没了（或没起来）时给出原因：退出码、信号或启动错误代码 */
  readonly exited: Promise<string>
  /** 返回时进程已经不在了 */
  stop(): Promise<string>
}

export function startAdapter(input: {
  command: string[]
  cwd: string
  env: Record<string, string>
}): AdapterProcess {
  const [file = '', ...args] = input.command
  const child = spawn(file, args, {
    cwd: input.cwd,
    env: { ...process.env, ...input.env },
    detached: true,
    // 标准错误里可能有对话内容，直接丢掉
    stdio: ['pipe', 'pipe', 'ignore'],
  })

  const killGroup = () => {
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
    }
  }

  const exited = new Promise<string>((resolve) => {
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) resolve(error.code ?? 'spawn failed')
    })
    child.on('exit', (code, signal) => {
      // 组里剩下的子进程可能还占着管道，一起收掉
      killGroup()
      resolve(signal ? `signal ${signal}` : `code ${code}`)
    })
  })
  // 适配器先走一步时写入会报 EPIPE，由退出处理接手
  child.stdin.on('error', () => {})

  return {
    stream: ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
    exited,
    async stop() {
      child.stdin.end()
      const timer = setTimeout(killGroup, EXIT_GRACE_MS)
      try {
        return await exited
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
