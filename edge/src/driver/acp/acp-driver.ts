import {
  client,
  methods,
  RequestError,
  type AnyMessage,
  type Stream,
} from '@agentclientprotocol/sdk'
import type { SessionOptions } from '@nerveagents/protocol'
import { EdgeError } from '../../errors.js'
import { AsyncQueue } from '../async-queue.js'
import type { AgentDriver, AgentProfile, DriverEvent, DriverSession } from '../types.js'
import { startAdapter, type AdapterProcess } from './adapter-process.js'
import { approvalOptions, isRecord, Translator, type TurnResult } from './translate.js'

const PROTOCOL_VERSION = 1
const AUTH_REQUIRED = -32000
const CANCELLED = { outcome: { outcome: 'cancelled' as const } }

type PermissionResponse = typeof CANCELLED | { outcome: { outcome: 'selected'; optionId: string } }

type PendingApproval = {
  optionIds: string[]
  respond(response: PermissionResponse): void
}

/** 不让官方库按它的结构定义检查：不认识的值会让它拒掉整条消息 */
const asIs = (params: unknown) => params

function notYet(what: string): EdgeError {
  return new EdgeError('internal', `${what} is not supported yet`)
}

/**
 * 会话更新在读到时就同步翻成事件，不交给官方库。官方库要读到回合的应答，
 * 应答前面的更新一定已经从这里过去、进了队列。官方库取一条这里才读一条，
 * 所以审批请求后面的更新也不会跑到它前面
 */
function takeUpdates(stream: Stream, onUpdate: (update: unknown) => void): Stream {
  const rest = new TransformStream<AnyMessage, AnyMessage>({
    transform(message, controller) {
      if ('method' in message && message.method === methods.client.session.update) {
        if (isRecord(message.params)) onUpdate(message.params.update)
      } else {
        controller.enqueue(message)
      }
    },
  })
  return { writable: stream.writable, readable: stream.readable.pipeThrough(rest) }
}

class AcpSession implements DriverSession {
  nativeSessionId = ''
  readonly options: SessionOptions = { model: null, effort: null, mode: null }
  readonly events = new AsyncQueue<DriverEvent>()

  private readonly translator = new Translator()
  private readonly approvals = new Map<string, PendingApproval>()
  private approvalCount = 0
  private turn: { cancelled: boolean } | undefined
  private lost = false
  private closing: Promise<void> | undefined
  private readonly connection

  constructor(private readonly adapter: AdapterProcess) {
    this.connection = client()
      .onRequest(methods.client.session.requestPermission, asIs, ({ params, signal }) =>
        this.askPermission(params, signal),
      )
      .connect(takeUpdates(adapter.stream, (update) => this.emit(this.translator.update(update))))
  }

  async start(cwd: string): Promise<void> {
    try {
      const { protocolVersion } = await this.connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      })
      if (protocolVersion !== PROTOCOL_VERSION) {
        throw new EdgeError(
          'adapter_exited',
          `adapter speaks ACP protocol version ${protocolVersion}, only ${PROTOCOL_VERSION} works`,
        )
      }
      const created = await this.connection.agent.request(methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      this.nativeSessionId = created.sessionId
    } catch (error) {
      throw await this.openFailure(error)
    }
    this.connection.signal.addEventListener('abort', () => void this.adapterLost())
    if (this.connection.signal.aborted) void this.adapterLost()
  }

  prompt(text: string): void {
    if (this.lost || this.closing) throw new EdgeError('adapter_exited', 'the adapter is gone')
    if (this.turn) throw new EdgeError('turn_in_progress', 'a turn is running')
    this.turn = { cancelled: false }
    this.connection.agent
      .request(methods.agent.session.prompt, {
        sessionId: this.nativeSessionId,
        prompt: [{ type: 'text', text }],
      })
      .then(
        (response) => this.finishTurn({ response }),
        (error: unknown) => {
          // 连接断了由 adapterLost 报告，不算回合自己结束
          if (this.connection.signal.aborted) return
          this.finishTurn({ error: error instanceof Error ? error.message : 'request failed' })
        },
      )
  }

  cancel(): void {
    if (!this.turn || this.lost || this.closing) return
    this.turn.cancelled = true
    // 发不出去说明连接断了，由 adapterLost 处理
    this.connection.agent
      .notify(methods.agent.session.cancel, { sessionId: this.nativeSessionId })
      .catch(() => {})
    this.withdrawAll()
  }

  answerApproval(approvalNativeId: string, optionId: string): void {
    const pending = this.approvals.get(approvalNativeId)
    if (!pending) throw new EdgeError('approval_not_pending', 'the approval is not pending')
    if (!pending.optionIds.includes(optionId)) {
      throw new EdgeError('invalid_request', 'the option was not offered')
    }
    this.approvals.delete(approvalNativeId)
    pending.respond({ outcome: { outcome: 'selected', optionId } })
  }

  async setOption(): Promise<SessionOptions> {
    throw notYet('setOption')
  }

  close(): Promise<void> {
    this.closing ??= this.shutDown()
    return this.closing
  }

  private async shutDown(): Promise<void> {
    for (const pending of this.approvals.values()) pending.respond(CANCELLED)
    this.approvals.clear()
    await this.adapter.stop()
    this.connection.close()
    this.events.end()
  }

  private async openFailure(error: unknown): Promise<EdgeError> {
    const disconnected = this.connection.signal.aborted
    const reason = await this.adapter.stop()
    this.connection.close()
    if (error instanceof EdgeError) return error
    if (disconnected) {
      return new EdgeError('adapter_exited', `adapter exited while opening a session (${reason})`)
    }
    const code = error instanceof RequestError ? error.code : undefined
    if (code === AUTH_REQUIRED) {
      return new EdgeError('agent_not_signed_in', 'the agent is not signed in')
    }
    return new EdgeError('internal', `adapter refused to open a session (error ${code})`)
  }

  private async adapterLost(): Promise<void> {
    if (this.lost || this.closing) return
    this.lost = true
    this.withdrawAll()
    // 连接也可能是单方面断的（比如一条消息超过 32 MiB），这时进程还在
    const reason = await this.adapter.stop()
    this.emit([{ type: 'error', code: 'adapter_exited', message: `adapter exited (${reason})` }])
    this.events.end()
  }

  private finishTurn(result: TurnResult): void {
    this.turn = undefined
    this.withdrawAll()
    this.emit(this.translator.turnEnd(result))
  }

  private askPermission(params: unknown, signal: AbortSignal): Promise<PermissionResponse> {
    // 回合之外或者取消之后来的审批没人能回答
    if (!this.turn || this.turn.cancelled || this.lost || this.closing) {
      return Promise.resolve(CANCELLED)
    }
    const request = isRecord(params) ? params : {}
    const { events, ...shown } = this.translator.approval(request.toolCall)
    const options = approvalOptions(request.options)
    const approvalNativeId = `approval-${++this.approvalCount}`
    this.emit(events)
    this.emit([{ type: 'approval_requested', approvalNativeId, ...shown, options }])
    return new Promise((respond, reject) => {
      this.approvals.set(approvalNativeId, {
        optionIds: options.map((option) => option.optionId),
        respond,
      })
      // agent 撤回了请求（$/cancel_request）
      signal.addEventListener('abort', () => {
        if (!this.approvals.delete(approvalNativeId)) return
        this.emit([{ type: 'approval_withdrawn', approvalNativeId }])
        reject(signal.reason)
      })
    })
  }

  private withdrawAll(): void {
    for (const [approvalNativeId, pending] of this.approvals) {
      this.approvals.delete(approvalNativeId)
      this.emit([{ type: 'approval_withdrawn', approvalNativeId }])
      pending.respond(CANCELLED)
    }
  }

  private emit(events: DriverEvent[]): void {
    for (const event of events) this.events.push(event)
  }
}

export function createAcpDriver(
  profile: AgentProfile,
  // 开会话多久不应答就放弃，T2.4 实现
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  opts: { responseTimeoutMs?: number } = {},
): AgentDriver {
  return {
    async detect() {
      throw notYet('detect')
    },
    async listOptions() {
      throw notYet('listOptions')
    },
    async open({ cwd, nativeSessionId, options }) {
      if (nativeSessionId !== undefined) throw notYet('reopening a session')
      if (Object.values(options ?? {}).some((value) => value !== undefined)) {
        throw notYet('choosing options')
      }
      const session = new AcpSession(
        startAdapter({
          command: profile.adapterCommand,
          cwd,
          env: { ...profile.env, [profile.cliPathEnv]: profile.cliPath },
        }),
      )
      await session.start(cwd)
      return session
    },
  }
}
