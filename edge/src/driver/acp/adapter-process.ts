// 适配器进程：单独一个进程组，经标准输入输出说话
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import process from 'node:process'
import { clearTimeout, setImmediate, setTimeout } from 'node:timers'
import { setTimeout as sleep } from 'node:timers/promises'
import { ndJsonStream, type Stream } from '@agentclientprotocol/sdk'
import { ADAPTER_ENV } from './leftovers.js'

/** 关掉输入之后等适配器自己退出这么久，让它把会话存好 */
export const EXIT_GRACE_MS = 2000
const TERM_GRACE_MS = 3000
const KILL_GRACE_MS = 5000
// 查进程组的间隔从短的开始，逐次加倍到长的
const FIRST_POLL_MS = 20
const LAST_POLL_MS = 200
// 进程退出后，管道里这么久读不到新东西就算读完了
const QUIET_MS = 20
const DRAIN_LIMIT_MS = 1000
// SIGKILL 之后退出事件还没来的话，最多再等这么久
const REAP_GRACE_MS = 1000

export interface AdapterProcess {
  readonly stream: Stream
  /** 这一次启动的记号，它启动的一切环境里都有 */
  readonly marker: string
  /** 进程没了（或没起来）时给出原因：退出码、信号或启动错误代码 */
  readonly exited: Promise<string>
  /** 返回时进程组里一个都不剩 */
  stop(): Promise<string>
  /** 结束整个进程组。先 SIGTERM，不够再 SIGKILL，组空了才返回 */
  killGroup(): Promise<void>
}

/** 组里还有没有活着的进程。已经结束、只是没人回收的不算 */
function groupAlive(group: number): boolean {
  try {
    // 只问不发。大多数时候组已经空了，不用扫 /proc
    process.kill(-group, 0)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
  }
  return readdirSync('/proc').some((name) => {
    if (!/^\d+$/.test(name)) return false
    let stat: string
    try {
      stat = readFileSync(`/proc/${name}/stat`, 'latin1')
    } catch {
      return false
    }
    // 第二项是程序名，里面可能有空格和括号，从最后一个右括号往后数
    const [state, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return Number(pgrp) === group && state !== 'Z'
  })
}

/** 返回时组已经空了，或者 SIGKILL 之后等够了时间（卡在内核里的进程） */
async function endGroup(group: number): Promise<void> {
  for (const [signal, grace] of [
    ['SIGTERM', TERM_GRACE_MS],
    ['SIGKILL', KILL_GRACE_MS],
  ] as const) {
    // 组里还有成员，组号就不会被别人拿走；空了以后绝不能再发信号
    if (!groupAlive(group)) return
    try {
      process.kill(-group, signal)
    } catch {
      // 刚好都没了，或者剩下的不许我们动
    }
    const deadline = Date.now() + grace
    let pause = FIRST_POLL_MS
    while (groupAlive(group) && Date.now() < deadline) {
      await sleep(Math.min(pause, Math.max(deadline - Date.now(), 0)))
      pause = Math.min(pause * 2, LAST_POLL_MS)
    }
  }
}

export function startAdapter(input: {
  command: string[]
  cwd: string
  env: Record<string, string>
}): AdapterProcess {
  const [file = '', ...args] = input.command
  const marker = randomUUID()
  // spawn 要等子进程执行了新程序才返回。先从本机启动，再由子进程进项目目录，
  // 否则网络盘在检查后断开时，整个边缘都会卡在 chdir。exec 保留进程号和进程组。
  // 目录、程序和参数全部作为独立的位置参数传入，不当作 shell 代码。
  const launch = 'unset CDPATH; cd -P "$1" || exit 125; shift; exec "$@"'
  const child = spawn('/bin/sh', ['-c', launch, 'nerveagents', input.cwd, file, ...args], {
    cwd: '/',
    env: { ...process.env, ...input.env, [ADAPTER_ENV]: marker },
    detached: true,
    // 标准错误里可能有对话内容，直接丢掉
    stdio: ['pipe', 'pipe', 'ignore'],
  })

  // 只做一次：组空过以后组号可能归了别人
  let killing: Promise<void> | undefined
  const killGroup = () => {
    const { pid } = child
    killing ??= pid === undefined || pid <= 1 ? Promise.resolve() : endGroup(pid)
    return killing
  }

  // 输出自己接：别的进程可能占着管道，适配器退出后不能等它关闭。
  // ndJsonStream 有多少读多少，这里不用管背压
  let output: ReadableStreamDefaultController<Uint8Array> | undefined
  let chunks = 0
  const finish = () => {
    output?.close()
    output = undefined
    child.stdout.destroy()
  }
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller
      child.stdout.on('data', (chunk: Buffer) => {
        chunks++
        output?.enqueue(chunk)
      })
      child.stdout.on('error', () => {})
      child.stdout.on('close', finish)
    },
    cancel() {
      output = undefined
      child.stdout.destroy()
    },
  })
  const drain = async () => {
    const deadline = Date.now() + DRAIN_LIMIT_MS
    let seen: number
    do {
      seen = chunks
      // 定时器之后、setImmediate 之前一定轮询过一次，管道里有东西就读到了
      await sleep(QUIET_MS)
      await new Promise((resolve) => setImmediate(resolve))
    } while (chunks !== seen && Date.now() < deadline)
    finish()
  }

  const exited = new Promise<string>((resolve) => {
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) resolve(error.code ?? 'spawn failed')
    })
    child.on('exit', (code, signal) => {
      child.stdin.destroy()
      // 组里剩下的进程一起收掉，再读完剩下的输出
      void killGroup().then(drain)
      const hint = code === 127 ? ' (command not found, ENOENT)' : ''
      resolve(signal ? `signal ${signal}` : `code ${code}${hint}`)
    })
  })
  // 适配器先走一步时写入会报 EPIPE，由退出处理接手
  child.stdin.on('error', () => {})
  // 写失败不报给连接：它一断，还没读的消息就丢了
  const writable = new WritableStream<Uint8Array>({
    write: (chunk) => new Promise((resolve) => child.stdin.write(chunk, () => resolve())),
  })

  return {
    stream: ndJsonStream(writable, readable),
    marker,
    exited,
    killGroup,
    async stop() {
      child.stdin.end()
      let timer: NodeJS.Timeout | undefined
      const stuck = new Promise<string>((resolve) => {
        timer = setTimeout(() => {
          const late = () => sleep(REAP_GRACE_MS, 'not responding', { ref: false })
          void killGroup().then(async () => resolve(await Promise.race([exited, late()])))
        }, EXIT_GRACE_MS)
      })
      const reason = await Promise.race([exited, stuck])
      clearTimeout(timer)
      await killGroup()
      return reason
    },
  }
}
