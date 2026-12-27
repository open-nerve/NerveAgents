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
import { startAdapter, type AdapterProcess } from './adapter-process.js'
import { agentText, isRecord } from './translate.js'

const PROTOCOL_VERSION = 1
const AUTH_REQUIRED = -32000
const SESSION_NOT_FOUND = -32002
export const CANCELLED = { outcome: { outcome: 'cancelled' as const } }

export type PermissionResponse =
  typeof CANCELLED | { outcome: { outcome: 'selected'; optionId: string } }

export type Handlers = {
  update?: (update: unknown) => void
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
function takeNotifications(stream: Stream, handlers: Handlers): Stream {
  const rest = new TransformStream<AnyMessage, AnyMessage>({
    transform(message, controller) {
      const method = 'method' in message && !('id' in message) ? message.method : undefined
      const params = 'params' in message ? message.params : undefined
      if (method === methods.client.session.update) {
        if (isRecord(params)) handlers.update?.(params.update)
      } else if (method === methods.client.auth.statusUpdate) {
        handlers.authStatus?.(params)
      } else {
        controller.enqueue(message)
      }
    },
  })
  return { writable: stream.writable, readable: stream.readable.pipeThrough(rest) }
}

export class AdapterConnection {
  private readonly adapter: AdapterProcess
  private readonly link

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
      .onRequest(methods.client.session.requestPermission, asIs, ({ params, signal }) =>
        handlers.permission ? handlers.permission(params, signal) : CANCELLED,
      )
      .connect(takeNotifications(this.adapter.stream, handlers))
  }

  get agent() {
    return this.link.agent
  }

  /** 连接断了就中止 */
  get signal(): AbortSignal {
    return this.link.signal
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

  /** 只结束进程，返回它怎么没的 */
  stopProcess(): Promise<string> {
    return this.adapter.stop()
  }

  /** 返回时进程已经不在了 */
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
    const code =
      error.code === AUTH_REQUIRED
        ? 'agent_not_signed_in'
        : error.code === SESSION_NOT_FOUND
          ? 'native_session_lost'
          : 'internal'
    return new EdgeError(code, agentText(error))
  }
}
