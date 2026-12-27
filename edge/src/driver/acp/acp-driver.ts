import { methods, RequestError } from '@agentclientprotocol/sdk'
import type { ChosenOptions, OptionId, SessionOptions } from '@nerveagents/protocol'
import { EdgeError } from '../../errors.js'
import { AsyncQueue } from '../async-queue.js'
import type { AgentDriver, AgentProfile, DriverEvent, DriverSession } from '../types.js'
import { checkCli, VERSION_TIMEOUT_MS } from '../version.js'
import { AdapterConnection, CANCELLED, type PermissionResponse } from './connection.js'
import { detectAgent, SIGN_IN_TIMEOUT_MS } from './detect.js'
import { OPTION_IDS, parseOptions, toSessionOptions, type AgentOptions } from './options.js'
import { agentText, approvalOptions, isRecord, Translator, type TurnResult } from './translate.js'

const INVALID_PARAMS = -32602
/** 回合之外来的这些是迟到的，丢掉，免得混进下一个回合 */
const TURN_ONLY = new Set<unknown>(['agent_message_chunk', 'tool_call', 'tool_call_update'])

type PendingApproval = {
  optionIds: string[]
  respond(response: PermissionResponse): void
}

function notYet(what: string): EdgeError {
  return new EdgeError('internal', `${what} is not supported yet`)
}

class AcpSession implements DriverSession {
  nativeSessionId = ''
  readonly events = new AsyncQueue<DriverEvent>()

  private readonly translator = new Translator()
  private current: AgentOptions = parseOptions(undefined)
  private readonly approvals = new Map<string, PendingApproval>()
  private approvalCount = 0
  private turn: { cancelled: boolean } | undefined
  private lost = false
  private closing: Promise<void> | undefined
  private readonly connection: AdapterConnection

  constructor(profile: AgentProfile, cwd: string) {
    this.connection = new AdapterConnection(profile, cwd, {
      update: (update) => this.receive(update),
      permission: (params, signal) => this.askPermission(params, signal),
    })
  }

  get options(): SessionOptions {
    return this.current.options
  }

  async start(cwd: string, chosen: ChosenOptions, skipRefused: boolean): Promise<void> {
    try {
      await this.connection.initialize()
      const created = await this.connection.agent.request(methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      this.nativeSessionId = created.sessionId
      this.current = parseOptions(created.configOptions)
      await this.choose(chosen, skipRefused)
    } catch (error) {
      throw await this.connection.failure(error)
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
          this.finishTurn({ error: agentText(error) })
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

  async setOption(id: OptionId, value: string): Promise<SessionOptions> {
    const gone = () => new EdgeError('adapter_exited', 'the adapter is gone')
    if (this.lost || this.closing) throw gone()
    try {
      await this.requestOption(id, value)
    } catch (error) {
      if (error instanceof EdgeError) throw error
      if (this.connection.signal.aborted || this.closing) throw gone()
      throw new EdgeError('internal', agentText(error))
    }
    return this.options
  }

  /** 按模型、强度、档位的顺序设；前一项可能改变后面几项的可选值 */
  private async choose(chosen: ChosenOptions, skipRefused: boolean): Promise<void> {
    for (const id of OPTION_IDS) {
      const value = chosen[id]
      if (value === undefined || this.options[id]?.current === value) continue
      try {
        await this.requestOption(id, value)
      } catch (error) {
        const refused = error instanceof EdgeError && error.code === 'option_invalid'
        if (!refused || !skipRefused) throw error
      }
    }
  }

  /** 拒绝这个值时抛 `option_invalid`，别的错误原样抛出 */
  private async requestOption(id: OptionId, value: string): Promise<void> {
    const refused = () =>
      new EdgeError('option_invalid', `the value of ${id} is not available`, id, this.options)
    const configId = this.current.configIds[id]
    if (configId === undefined) throw refused()
    try {
      const response = await this.connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId: this.nativeSessionId,
        configId,
        value,
      })
      this.current = parseOptions(isRecord(response) ? response.configOptions : undefined)
    } catch (error) {
      if (error instanceof RequestError && error.code === INVALID_PARAMS) throw refused()
      throw error
    }
  }

  close(): Promise<void> {
    this.closing ??= this.shutDown()
    return this.closing
  }

  private async shutDown(): Promise<void> {
    for (const pending of this.approvals.values()) pending.respond(CANCELLED)
    this.approvals.clear()
    await this.connection.close()
    this.events.end()
  }

  private receive(update: unknown): void {
    const kind = isRecord(update) ? update.sessionUpdate : undefined
    if (isRecord(update) && kind === 'config_option_update') {
      this.current = parseOptions(update.configOptions)
      this.emit([{ type: 'options_changed', options: this.options }])
      return
    }
    if (!this.turn && TURN_ONLY.has(kind)) return
    this.emit(this.translator.update(update))
  }

  private async adapterLost(): Promise<void> {
    if (this.lost || this.closing) return
    this.lost = true
    this.withdrawAll()
    // 连接也可能是单方面断的（比如一条消息超过 32 MiB），这时进程还在
    const reason = await this.connection.stopProcess()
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
  // responseTimeoutMs：开会话多久不应答就放弃，T2.4 实现
  opts: { responseTimeoutMs?: number; versionTimeoutMs?: number; signInTimeoutMs?: number } = {},
): AgentDriver {
  const versionMs = opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS
  const signInMs = opts.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS
  return {
    detect: () => detectAgent(profile, { versionMs, signInMs }),
    async listOptions(cwd) {
      await checkCli(profile, versionMs)
      const connection = new AdapterConnection(profile, cwd)
      try {
        await connection.initialize()
        const response = await connection.agent.request(methods.agent.session.options, { cwd })
        return toSessionOptions(response.configOptions)
      } catch (error) {
        throw await connection.failure(error)
      } finally {
        await connection.close()
      }
    },
    async open({ cwd, nativeSessionId, options, skipRefusedOptions }) {
      if (nativeSessionId !== undefined) throw notYet('reopening a session')
      await checkCli(profile, versionMs)
      const session = new AcpSession(profile, cwd)
      await session.start(cwd, options ?? {}, skipRefusedOptions ?? false)
      return session
    },
  }
}
