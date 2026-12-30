// 起一个适配器进程并和它握手。开会话、取选项、查登录状态都从这里开始
import {
  client,
  methods,
  RequestError,
  type AnyMessage,
  type Stream,
} from '@agentclientprotocol/sdk'
import { EdgeError } from '../../errors.js'
import type { AgentProfile } from '../types.js'
import { EXIT_GRACE_MS, startAdapter, type AdapterProcess } from './adapter-process.js'
import { agentText, isRecord } from './translate.js'

const PROTOCOL_VERSION = 1
const AUTH_REQUIRED = -32000
const SESSION_NOT_FOUND = -32002
const INVALID_REQUEST = -32600
export const CANCELLED = { outcome: { outcome: 'cancelled' as const } }

export type PermissionResponse =
  typeof CANCELLED | { outcome: { outcome: 'selected'; optionId: string } }

export type Handlers = {
  update?: (sessionId: unknown, update: unknown) => void | Promise<void>
  authStatus?: (status: unknown) => void
  permission?: (params: unknown, signal: AbortSignal) => Promise<PermissionResponse>
}

/** 不让官方库按它的结构定义检查：不认识的值会让它拒掉整条消息 */
const asIs = (params: unknown) => params

/**
 * 通知在读到时就同步处理，不交给官方库。官方库要读到回合的应答，
 * 应答前面的更新一定已经从这里过去、进了队列。官方库取一条这里才读一条，
 * 所以审批请求后面的更新也不会跑到它前面
 */
function takeNotifications(stream: Stream, handlers: Handlers, heard: () => void): Stream {
  const rest = new TransformStream<AnyMessage, AnyMessage>({
    transform(message, controller) {
      heard()
      const method = 'method' in message && !('id' in message) ? message.method : undefined
      const params = 'params' in message ? message.params : undefined
      if (method === methods.client.session.update) {
        if (isRecord(params)) return handlers.update?.(params.sessionId, params.update)
      } else if (method === methods.client.auth.statusUpdate) {
        handlers.authStatus?.(params)
      } else {
        controller.enqueue(message)
      }
    },
  })
  return { writable: stream.writable, readable: stream.readable.pipeThrough(rest) }
}

/** 应答写出去之后告诉一声，关闭前要等审批的回答写完 */
function reportResponses(stream: Stream, sent: (id: unknown) => void): Stream {
  const writer = stream.writable.getWriter()
  const writable = new WritableStream<AnyMessage>({
    async write(message) {
      await writer.write(message)
      if (!('method' in message)) sent(message.id)
    },
  })
  return { writable, readable: stream.readable }
}

export class AdapterConnection {
  private readonly adapter: AdapterProcess
  private readonly link
  /** 收到了、回答还没写出去的审批请求 */
  private readonly unanswered = new Set<unknown>()
  private allAnswered: (() => void) | undefined
  private heard: (() => void) | undefined

  constructor(profile: AgentProfile, cwd: string, handlers: Handlers = {}) {
    try {
      this.adapter = startAdapter({
        command: profile.adapterCommand,
        cwd,
        env: { ...profile.env, [profile.cliPathEnv]: profile.cliPath },
      })
    } catch (error) {
      // 有些起不来的原因是当场抛出的
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'spawn failed'
      throw new EdgeError('adapter_exited', `the adapter could not be started (${code})`)
    }
    this.link = client()
      .onRequest(methods.client.session.requestPermission, asIs, (request) => {
        this.unanswered.add(request.requestId)
        return handlers.permission ? handlers.permission(request.params, request.signal) : CANCELLED
      })
      .connect(
        reportResponses(
          takeNotifications(this.adapter.stream, handlers, () => this.heard?.()),
          (id) => {
            this.unanswered.delete(id)
            if (this.unanswered.size === 0) this.allAnswered?.()
          },
        ),
      )
  }

  get agent() {
    return this.link.agent
  }

  /** 连接断了就中止 */
  get signal(): AbortSignal {
    return this.link.signal
  }

  /** 适配器这一次启动的记号 */
  get marker(): string {
    return this.adapter.marker
  }

  /** 适配器进程一退出就给出结果；这时管道里可能还有没读的消息 */
  get exited(): Promise<string> {
    return this.adapter.exited
  }

  /** 连接断开时返回，适配器写出来的消息这时都读过了 */
  disconnected(): Promise<void> {
    return new Promise((resolve) => {
      if (this.signal.aborted) resolve()
      else this.signal.addEventListener('abort', () => resolve())
    })
  }

  async initialize(): Promise<void> {
    const { protocolVersion } = await this.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw new EdgeError(
        'adapter_exited',
        `adapter speaks ACP protocol version ${protocolVersion}, only ${PROTOCOL_VERSION} works`,
      )
    }
  }

  /**
   * 做一件要适配器应答的事。它连续这么久没有任何消息就放弃，每来一条重新计时；
   * `signal` 中止时也放弃
   */
  async unlessSilent<T>(limitMs: number, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    let leave = () => {}
    const givenUp = new Promise<never>((_, reject) => {
      leave = () => reject(signal?.reason)
      signal?.addEventListener('abort', leave)
      this.heard = () => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          reject(new EdgeError('adapter_exited', 'the adapter stopped answering'))
        }, limitMs)
      }
      this.heard()
    })
    try {
      return await Promise.race([work(), givenUp])
    } finally {
      this.heard = undefined
      clearTimeout(timer)
      signal?.removeEventListener('abort', leave)
    }
  }

  /** 等审批的回答都写出去。适配器不读输入或者没了，就不再等 */
  async answersSent(): Promise<void> {
    if (this.unanswered.size === 0 || this.signal.aborted) return
    let timer: NodeJS.Timeout | undefined
    await new Promise<void>((resolve) => {
      this.allAnswered = resolve
      this.signal.addEventListener('abort', () => resolve())
      timer = setTimeout(resolve, EXIT_GRACE_MS)
    })
    clearTimeout(timer)
  }

  /** 只结束进程，返回它怎么没的 */
  stopProcess(): Promise<string> {
    return this.adapter.stop()
  }

  /** 返回时进程组里一个都不剩 */
  async close(): Promise<void> {
    await this.adapter.stop()
    this.link.close()
  }

  /** 打开过程中出了错：关掉适配器，换成我们的错误 */
  async failure(error: unknown): Promise<EdgeError> {
    const disconnected = this.signal.aborted
    const reason = await this.stopProcess()
    this.link.close()
    if (error instanceof EdgeError) return error
    if (disconnected) {
      return new EdgeError('adapter_exited', `adapter exited before answering (${reason})`)
    }
    if (!(error instanceof RequestError)) {
      return new EdgeError('internal', 'the adapter gave an answer that cannot be read')
    }
    const { code: given, data } = error
    if (given === INVALID_REQUEST && isRecord(data) && data.reason === 'thread_active_writer') {
      return new EdgeError('session_in_use', 'the session is open in another program')
    }
    const code =
      given === AUTH_REQUIRED
        ? 'agent_not_signed_in'
        : given === SESSION_NOT_FOUND
          ? 'native_session_lost'
          : 'internal'
    return new EdgeError(code, agentText(error))
  }
}
