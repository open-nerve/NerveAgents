import { methods, RequestError } from '@agentclientprotocol/sdk'
import type { ChosenOptions, OptionId, SessionOptions } from '@nerveagents/protocol'
import { EdgeError } from '../../errors.js'
import { AsyncQueue } from '../async-queue.js'
import type { AgentDriver, AgentProfile, DriverEvent, DriverSession } from '../types.js'
import { checkCli, VERSION_TIMEOUT_MS } from '../version.js'
import { AdapterConnection, CANCELLED, type PermissionResponse } from './connection.js'
import { detectAgent, SIGN_IN_TIMEOUT_MS } from './detect.js'
import { OPTION_IDS, parseOptions, toSessionOptions, type AgentOptions } from './options.js'
import { Replay, reopenSession } from './reopen.js'
import { agentText, approvalOptions, isRecord, Translator, type TurnResult } from './translate.js'

const INVALID_PARAMS = -32602
export const RESPONSE_TIMEOUT_MS = 60_000
/** 回合之外来的这些是迟到的，丢掉，免得混进下一个回合 */
const TURN_ONLY = new Set<unknown>(['agent_message_chunk', 'tool_call', 'tool_call_update'])

type PendingApproval = {
  optionIds: string[]
  respond(response: PermissionResponse): void
}

class AcpSession implements DriverSession {
  nativeSessionId = ''
  readonly events = new AsyncQueue<DriverEvent>()

  private readonly translator = new Translator()
  private current: AgentOptions = parseOptions(undefined)
  private readonly approvals = new Map<string, PendingApproval>()
  private approvalCount = 0
  private turn: { cancelled: boolean } | undefined
  private replay: Replay | undefined
  private losing: Promise<void> | undefined
  private lost = false
  private closing: Promise<void> | undefined
  private readonly connection: AdapterConnection

  constructor(
    profile: AgentProfile,
    cwd: string,
    private readonly responseMs: number,
  ) {
    this.connection = new AdapterConnection(profile, cwd, {
      update: (update) => this.receive(update),
      permission: (params, signal) => this.askPermission(params, signal),
    })
  }

  get options(): SessionOptions {
    return this.current.options
  }

  async start(input: {
    cwd: string
    nativeSessionId?: string
    replayHistory: boolean
    chosen: ChosenOptions
    skipRefused: boolean
  }): Promise<void> {
    try {
      await this.connection.unlessSilent(this.responseMs, async () => {
        await this.connection.initialize()
        await this.enter(input.cwd, input.nativeSessionId, input.replayHistory)
        await this.choose(input.chosen, input.skipRefused)
      })
    } catch (error) {
      throw await this.connection.failure(error)
    }
    this.connection.signal.addEventListener('abort', () => this.adapterLost())
    if (this.connection.signal.aborted) this.adapterLost()
  }

  /** 新建会话，或者重开已有的 */
  private async enter(cwd: string, sessionId: string | undefined, history: boolean): Promise<void> {
    const { agent } = this.connection
    if (sessionId === undefined) {
      const created = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
      this.nativeSessionId = created.sessionId
      this.current = parseOptions(created.configOptions)
      return
    }
    this.nativeSessionId = sessionId
    if (history) this.replay = new Replay()
    const configOptions = await reopenSession(agent, { sessionId, cwd, history })
    this.current = parseOptions(configOptions)
    if (!this.replay) return
    // 应答之后的消息还没有读到，攒下的都在它们前面
    this.emit(this.translator.boundary())
    const { replay } = this
    this.replay = undefined
    this.emit(replay.finish())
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
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new EdgeError('internal', 'the agent did not answer in time'))
      }, this.responseMs)
    })
    try {
      await Promise.race([this.requestOption(id, value), late])
    } catch (error) {
      if (error instanceof EdgeError) throw error
      if (this.connection.signal.aborted || this.closing) throw gone()
      throw new EdgeError('internal', agentText(error))
    } finally {
      clearTimeout(timer)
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
    await this.connection.answersSent()
    await this.connection.close()
    // 适配器先出了事的话，让它把 error 发完
    await this.losing
    this.events.end()
  }

  private receive(update: unknown): void {
    const kind = isRecord(update) ? update.sessionUpdate : undefined
    if (isRecord(update) && kind === 'config_option_update') {
      const before = JSON.stringify(this.options)
      this.current = parseOptions(update.configOptions)
      if (JSON.stringify(this.options) === before) return
      this.emit([{ type: 'options_changed', options: this.options }])
      return
    }
    // 重放里的用户消息不要，但它说明上一个回合到头了
    if (this.replay && kind === 'user_message_chunk') {
      this.emit(this.translator.boundary())
      this.replay.boundary()
    }
    if (!this.turn && !this.replay && TURN_ONLY.has(kind)) return
    this.emit(this.translator.update(update))
  }

  private adapterLost(): void {
    if (this.lost || this.closing) return
    this.lost = true
    this.losing = this.reportLoss()
  }

  private async reportLoss(): Promise<void> {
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
    for (const event of events) {
      if (this.replay) this.replay.add(event)
      else this.events.push(event)
    }
  }
}

export function createAcpDriver(
  profile: AgentProfile,
  // responseTimeoutMs：开会话时适配器多久没有任何消息、改选项多久没应答就放弃
  opts: { responseTimeoutMs?: number; versionTimeoutMs?: number; signInTimeoutMs?: number } = {},
): AgentDriver {
  const versionMs = opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS
  const signInMs = opts.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS
  const responseMs = opts.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS
  return {
    detect: () => detectAgent(profile, { versionMs, signInMs }),
    async listOptions(cwd) {
      await checkCli(profile, versionMs)
      const connection = new AdapterConnection(profile, cwd)
      try {
        return await connection.unlessSilent(responseMs, async () => {
          await connection.initialize()
          const response = await connection.agent.request(methods.agent.session.options, { cwd })
          return toSessionOptions(response.configOptions)
        })
      } catch (error) {
        throw await connection.failure(error)
      } finally {
        await connection.close()
      }
    },
    async open({ cwd, nativeSessionId, options, replayHistory, skipRefusedOptions }) {
      if (replayHistory && nativeSessionId === undefined) {
        throw new EdgeError('internal', 'there is no history without a session')
      }
      await checkCli(profile, versionMs)
      const session = new AcpSession(profile, cwd, responseMs)
      await session.start({
        cwd,
        ...(nativeSessionId !== undefined && { nativeSessionId }),
        replayHistory: replayHistory ?? false,
        chosen: options ?? {},
        skipRefused: skipRefusedOptions ?? false,
      })
      return session
    },
  }
}
