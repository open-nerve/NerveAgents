// 打包好的整个边缘程序，在它自己的进程里，和一个只接待它的中心。给检查用起来和会话管理一样：
// 审批照样先由检查程序看过，记录和实时内容照样对过
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { PROTOCOL_VERSION } from '@nerveagents/protocol'
import type {
  CenterToEdge,
  Command,
  EdgeToCenter,
  PromptResult,
  SetOptionResult,
} from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { WebSocketServer, WebSocket } from 'ws'
import { EdgeError } from '../src/errors.js'
import type { SessionManager, SessionManagerDeps } from '../src/session/session-manager.js'
import type { StoredResult } from '../src/store/commands.js'
import { expect, within, type Bench } from './harness.js'

/** 正式的打包，由 `conformance` 这个脚本先做好。它在这个包的目录里运行 */
const CLI = resolve('dist/cli.js')
const MACHINE = 'conformance'
const COMMAND_MS = 120_000
const EXIT_MS = 25_000
const KILL_MS = 5_000

/** 检查对会话管理用到的部分 */
export type Manager = Pick<
  SessionManager,
  'prompt' | 'cancel' | 'answerApproval' | 'setOption' | 'setWatching' | 'stop'
>

export interface Program {
  /** 给 `chat` 的：指令发给程序，它送来的都交给 `deps` */
  manager(deps: Pick<SessionManagerDeps, 'records' | 'live' | 'info'>): Manager
  /** 用 SIGKILL 杀掉，马上再起一个 */
  restart(): Promise<void>
  /** 会话还没建好也能停，和 manager.stop 共用一次清理 */
  stop(): Promise<void>
  /** 有没有没收尾的回合 */
  isMarked(sessionId: string): boolean
}

export async function startProgram(bench: Bench): Promise<Program> {
  // 在 agent 的目录外面，又在这一项自己的目录里，留下来的进程才找得到
  const root = dirname(bench.dir)
  const home = join(root, 'home')
  await mkdir(home, { mode: 0o700 })
  const credential = randomUUID()
  await writeFile(join(home, 'credential'), credential, { mode: 0o600 })
  const server = createServer()
  const center = new WebSocketServer({ server })

  async function closeCenter() {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    // 没完成握手的连接归 HTTP 服务管，已经升级的归 WebSocket 服务管。
    server.closeAllConnections()
    const disconnected = new Promise<void>((resolve) => center.close(() => resolve()))
    for (const socket of center.clients) socket.terminate()
    await Promise.all([closed, disconnected])
  }

  let deps: Parameters<Program['manager']>[0] | undefined
  /** 唯一通过握手，可以收发消息的连接 */
  let line: WebSocket | undefined
  let child: ChildProcess
  let lastSeq = 0
  let commands = 0
  let isValid = true
  const watched = new Set<string>()
  /** 每条消息的原生编号和文字 */
  const messages = new Map<string, string>()
  let isRepeatedExactly = true
  /** 还没有结果的是 undefined */
  const results = new Map<string, StoredResult | undefined>()

  const say = (m: CenterToEdge) => line?.send(JSON.stringify(m))

  function settle({ commandId, ...result }: { commandId: string } & StoredResult): void {
    results.set(commandId, result)
    say({ type: 'command_result_ack', commandId })
  }

  async function receive(m: EdgeToCenter): Promise<void> {
    switch (m.type) {
      case 'hello': {
        const waiting = [...results].flatMap(([id, result]) => (result ? [] : [id]))
        say({ type: 'hello_ok', serverVersion: m.edgeVersion })
        say({ type: 'commands_pending', commandIds: waiting })
        for (const sessionId of watched) say({ type: 'watch', sessionId, on: true })
        return
      }
      case 'commands_state':
        return m.seen.forEach(settle)
      case 'command_result':
        return settle(m)
      case 'live':
        return deps?.live.emit(m.sessionId, m.turnId, m.event)
      case 'session_info':
        return deps?.info.emit(m.sessionId, m)
      case 'records':
        for (const record of m.records) {
          // 没收到确认会重发，编号一样的只算一次
          if (record.seq <= lastSeq) continue
          lastSeq = record.seq
          // 恢复时最后一条会再记一次，原生编号有过的就跳过，和真的中心一样
          if (record.kind === 'agent_message') {
            const { nativeId, body } = record
            const recorded = messages.get(nativeId)
            isRepeatedExactly &&= (recorded ?? body.text) === body.text
            if (recorded !== undefined) continue
            messages.set(nativeId, body.text)
          }
          await deps?.records.append(m.sessionId, record)
        }
        say({ type: 'records_ack', sessionId: m.sessionId, ackedSeq: lastSeq })
    }
  }

  center.on('connection', (socket) => {
    socket.on('close', () => {
      if (line === socket) line = undefined
    })
    // 一条做完才做下一条
    let queue = Promise.resolve()
    socket.on('error', () => {})
    socket.on('message', (data) => {
      queue = queue
        .then(() => {
          if (socket.readyState !== WebSocket.OPEN) return
          const message = parseEdgeToCenter((data as Buffer).toString())
          if (line !== socket) {
            // 只监听本机也可能有无关连接。握手通过之前，不能顶掉原连接或交进记录。
            if (
              message.type !== 'hello' ||
              message.machineId !== MACHINE ||
              message.credential !== credential ||
              message.protocolVersion !== PROTOCOL_VERSION
            )
              return socket.terminate()
            line?.terminate()
            line = socket
          } else if (message.type === 'hello') {
            isValid = false
            return socket.terminate()
          }
          return receive(message)
        })
        .catch(() => {
          if (line === socket) isValid = false
          socket.terminate()
        })
    })
  })

  async function start(): Promise<void> {
    child = spawn(process.execPath, [bench.program?.cli ?? CLI, 'run'], {
      cwd: home,
      env: { ...process.env, NERVEAGENTS_HOME: home },
      // 日志里没有对话内容，但检查的输出里只放我们挑过的话
      stdio: 'ignore',
    })
    await once(child, 'spawn')
  }

  try {
    server.listen(0, '127.0.0.1')
    await once(center, 'listening')
    const config = {
      serverUrl: `http://127.0.0.1:${(center.address() as AddressInfo).port}`,
      insecure: true,
      machineId: MACHINE,
      allowedRoots: [root],
      ...(bench.program && { agents: { codex: bench.program.codex } }),
    }
    await writeFile(join(home, 'config.json'), JSON.stringify(config))
    await start()
  } catch (error) {
    await closeCenter()
    throw error
  }

  async function ended(signal: NodeJS.Signals): Promise<number | null> {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return child.exitCode
    const exited = once(child, 'exit')
    child.kill(signal)
    try {
      await within('the program ends', EXIT_MS, exited)
    } catch (error) {
      child.kill('SIGKILL')
      await within('the program ends after a kill', KILL_MS, exited)
      throw error
    }
    return child.exitCode
  }

  async function ask<K extends Command['kind']>(
    kind: K,
    params: Extract<Command, { kind: K }>['params'],
  ): Promise<StoredResult['result']> {
    const commandId = `c${++commands}`
    await bench.until('the program is connected', COMMAND_MS, () => line)
    results.set(commandId, undefined)
    say({ type: 'command', commandId, kind, params } as Command)
    const { ok, error, result } = await bench.until('a command has a result', COMMAND_MS, () =>
      results.get(commandId),
    )
    if (!ok) throw new EdgeError(error?.code ?? 'internal', 'the command has failed')
    return result
  }

  let stopped: Promise<void> | undefined
  const stop = () => (stopped ??= close())
  async function close(): Promise<void> {
    const code = await ended('SIGTERM').finally(closeCenter)
    expect(code === 0, `the program ends normally when it is asked to, not with ${code}`)
    expect(isValid, 'everything the program sends follows the protocol')
    expect(isRepeatedExactly, 'a message that is recorded again has the same text')
  }

  return {
    manager(given) {
      deps = given
      return {
        prompt: async (p) => (await ask('prompt', { ...p, lastSeq })) as unknown as PromptResult,
        cancel: async (sessionId, turnId) => void (await ask('cancel', { sessionId, turnId })),
        answerApproval: async (sessionId, approvalId, optionId) =>
          void (await ask('answer_approval', { sessionId, approvalId, optionId })),
        setOption: async (p) => (await ask('set_option', p)) as unknown as SetOptionResult,
        setWatching(sessionId, on) {
          if (on) watched.add(sessionId)
          else watched.delete(sessionId)
          say({ type: 'watch', sessionId, on })
        },
        stop,
      }
    },
    stop,
    async restart() {
      await ended('SIGKILL')
      expect(!stopped && child.signalCode === 'SIGKILL', 'the program was killed before restarting')
      line?.terminate()
      line = undefined
      await start()
    },
    isMarked: (sessionId) =>
      existsSync(join(home, 'machines', MACHINE, 'v2', 'turns', `${sessionId}.json`)),
  }
}
