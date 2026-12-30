import { ToolExecution } from './tool-execution.js'
import { ToolAccess } from './tool-access.js'
import { randomUUID } from 'node:crypto'
import { methods, RequestError } from '@agentclientprotocol/sdk'
import type { ChosenOptions, OptionId, SessionOptions } from '@nerveagents/protocol'
import { EdgeError } from '../../errors.js'
import type { Logger } from '../../log.js'
import { AsyncQueue } from '../async-queue.js'
import type {
  ToolActivity,
  AgentDriver,
  AgentProfile,
  DriverEvent,
  DriverSession,
} from '../types.js'
import { checkCli, VERSION_TIMEOUT_MS } from '../version.js'
import { Background } from './background.js'
import { AdapterConnection, CANCELLED, type PermissionResponse } from './connection.js'
import { detectAgent, SIGN_IN_TIMEOUT_MS } from './detect.js'
import { endLeftovers, existingPids } from './leftovers.js'
import { OPTION_IDS, parseOptions, toSessionOptions, type AgentOptions } from './options.js'
import { Replay, reopenSession } from './reopen.js'
import { agentText, cliExit, isRecord, Translator, type TurnResult } from './translate.js'

const INVALID_PARAMS = -32602
export const RESPONSE_TIMEOUT_MS = 60_000
/** 回合之外只有能按原身份核实的迟到结果可以补回 */
const TURN_ONLY = new Set<unknown>(['agent_message_chunk', 'tool_call', 'tool_call_update'])

type PendingApproval = {
  plan?: true
  prepared?: true
  optionIds: string[]
  respond(response: PermissionResponse): void
}

/** `toolCalls`：这个回合起的工具调用，它没结束适配器就没了的话，要靠编号找它们留下的命令 */
type Turn = { cancelled: boolean; toolCalls: Set<string>; before: ReadonlySet<number> | undefined }

class AcpSession implements DriverSession {
  nativeSessionId = ''
  readonly events = new AsyncQueue<DriverEvent>()

  private fresh = false
  private execution: ToolExecution | undefined
  private prepared: ToolExecution | undefined
  private readonly lifetime = new AbortController()
  private readonly translator: Translator
  private current: AgentOptions = parseOptions(undefined)
  private readonly approvals = new Map<string, PendingApproval>()
  private approvalCount = 0
  private turn: Turn | undefined
  private finishing: Promise<void> | undefined
  private hadToolCalls = false
  private replay: Replay | undefined
  private losing: Promise<void> | undefined
  /** 适配器没了就中止 */
  private readonly lost = new AbortController()
  private optionsAsked = 0
  private optionsAnswered = 0
  private closing: Promise<void> | undefined
  private readonly connection: AdapterConnection

  constructor(
    private readonly profile: AgentProfile,
    private readonly cwd: string,
    private readonly access: ToolAccess,
    private readonly responseMs: number,
    private readonly log: Logger | undefined,
  ) {
    this.translator = new Translator(
      cwd,
      (event) => this.emit([event]),
      (note) => this.execution?.progress(note),
    )
    this.connection = new AdapterConnection(profile, cwd, {
      update: (sessionId, update) => {
        if (this.nativeSessionId && sessionId === this.nativeSessionId) return this.receive(update)
      },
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
    signal: AbortSignal | undefined
  }): Promise<void> {
    const work = async () => {
      await this.connection.initialize()
      await this.enter(input.cwd, input.nativeSessionId, input.replayHistory)
      await this.choose(input.chosen, input.skipRefused)
    }
    try {
      await this.connection.unlessSilent(this.responseMs, work, input.signal)
    } catch (error) {
      throw await this.connection.failure(error)
    }
    // 进程退出和连接断开，哪个先到都算没了。退出到断开之间可能隔好几秒
    void this.connection.exited.then(() => this.adapterLost())
    void this.connection.disconnected().then(() => this.adapterLost())
  }

  /** 新建会话，或者重开已有的 */
  private async enter(cwd: string, sessionId: string | undefined, history: boolean): Promise<void> {
    const { agent } = this.connection
    if (sessionId === undefined) {
      const created = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
      this.nativeSessionId = created.sessionId
      this.fresh = true
      this.current = parseOptions(created.configOptions)
      return
    }
    this.nativeSessionId = sessionId
    if (history) {
      this.replay = new Replay()
      this.beginTools(true)
    }
    const configOptions = await reopenSession(agent, { sessionId, cwd, history })
    this.current = parseOptions(configOptions)
    if (!this.replay) return
    // 应答之后的消息还没有读到，攒下的都在它们前面
    this.emit(this.translator.boundary())
    const { replay } = this
    this.replay = undefined
    this.emit(replay.finish())
  }

  private beginTools(replayed = false) {
    this.translator.begin({
      threadId: this.nativeSessionId,
      executionId: randomUUID(),
      scopeId: randomUUID(),
      ...(replayed && { replayed: true }),
    })
  }

  async prepareTools(executionId: string, signal: AbortSignal) {
    if (this.turn) throw new EdgeError('turn_in_progress', 'a turn is running')
    this.prepared = undefined
    const execution = await ToolExecution.prepare(
      {
        access: this.access,
        executionId,
        threadId: this.nativeSessionId,
        cwd: this.cwd,
        signal: AbortSignal.any([this.lifetime.signal, this.lost.signal, signal]),
        publish: (event) => this.activity(event),
      },
      this.fresh,
    )
    this.prepared = execution
    return execution.before
  }

  prompt(text: string): void {
    if (this.lost.signal.aborted || this.closing) {
      throw new EdgeError('adapter_exited', 'the adapter is gone')
    }
    if (this.turn) throw new EdgeError('turn_in_progress', 'a turn is running')
    this.fresh = false
    this.execution = this.prepared
    this.prepared = undefined
    if (this.execution) this.translator.begin(this.execution.locator.scope)
    else this.beginTools()
    this.turn = { cancelled: false, toolCalls: new Set(), before: this.beforeTurn() }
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
          // CLI 没了按适配器没了处理：它在跑的命令没人管了，要先结束，才能有下一个回合
          const gone = cliExit(error)
          if (gone !== undefined) return this.adapterLost(gone)
          this.finishTurn({ error: agentText(error) })
        },
      )
  }

  /** 只有旧回合用过工具，才可能有特意留下的后台服务。分不清就不单独结束命令。 */
  private beforeTurn(): ReadonlySet<number> | undefined {
    if (!this.hadToolCalls || !this.profile.toolCallEnv) return new Set()
    try {
      return existingPids()
    } catch {
      this.log?.warn('cannot identify earlier commands', { agent: this.profile.kind })
      return undefined
    }
  }

  cancel(): void {
    if (!this.turn || this.finishing || this.lost.signal.aborted || this.closing) return
    if (!this.approvals.size) this.translator.cancelling()
    this.turn.cancelled = true
    // 发不出去说明连接断了，由 adapterLost 处理
    this.connection.agent
      .notify(methods.agent.session.cancel, { sessionId: this.nativeSessionId })
      .catch(() => {})
    this.withdrawAll()
  }

  async prepareApproval(id: string, optionId: string): Promise<ToolActivity[]> {
    const pending = this.approvals.get(id)
    if (optionId !== 'implement_plan' || !this.execution || !pending?.plan) return []
    const changes = await this.execution.approval()
    if (this.approvals.get(id) !== pending)
      throw new EdgeError('approval_not_pending', 'the approval is not pending')
    for (const change of changes) this.translator.remember(change)
    pending.prepared = true
    return changes
  }

  answerApproval(approvalNativeId: string, optionId: string): void {
    const pending = this.approvals.get(approvalNativeId)
    if (!pending) throw new EdgeError('approval_not_pending', 'the approval is not pending')
    if (!pending.optionIds.includes(optionId)) {
      throw new EdgeError('invalid_request', 'the option was not offered')
    }
    if (pending.plan && this.execution) {
      if (optionId === 'implement_plan' && !pending.prepared)
        throw new EdgeError('invalid_request', 'approval boundary not checked')
      this.execution.answer(optionId === 'implement_plan')
    }
    this.approvals.delete(approvalNativeId)
    pending.respond({ outcome: { outcome: 'selected', optionId } })
  }

  async setOption(id: OptionId, value: string): Promise<SessionOptions> {
    const gone = () => new EdgeError('adapter_exited', 'the adapter is gone')
    const { signal } = this.lost
    if (signal.aborted || this.closing) throw gone()
    const asked = this.requestOption(id, value)
    let timer: NodeJS.Timeout | undefined
    let leave = () => {}
    const givenUp = new Promise<never>((_, reject) => {
      leave = () => reject(gone())
      signal.addEventListener('abort', leave)
      timer = setTimeout(() => {
        // 调用方按没改成处理，之后应答到了、整套变了，要另外告诉它
        this.announceLate(asked)
        reject(new EdgeError('internal', 'the agent did not answer in time'))
      }, this.responseMs)
    })
    try {
      await Promise.race([asked, givenUp])
    } catch (error) {
      if (error instanceof EdgeError) throw error
      if (this.connection.signal.aborted || this.closing) throw gone()
      throw new EdgeError('internal', agentText(error))
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', leave)
    }
    return this.options
  }

  private announceLate(asked: Promise<boolean>): void {
    asked.then(
      (changed) => {
        if (!changed || this.lost.signal.aborted || this.closing) return
        this.emit([{ type: 'options_changed', options: this.options }])
      },
      // 晚到的是拒绝或者出错，整套没变
      () => {},
    )
  }

  /** 换上 agent 给的整套，返回有没有变化 */
  private refresh(configOptions: unknown): boolean {
    const before = JSON.stringify(this.options)
    this.current = parseOptions(configOptions)
    return JSON.stringify(this.options) !== before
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

  /** 返回整套有没有变化。拒绝这个值时抛 `option_invalid`，别的错误原样抛出 */
  private async requestOption(id: OptionId, value: string): Promise<boolean> {
    const refused = () =>
      new EdgeError('option_invalid', `the value of ${id} is not available`, id, this.options)
    const configId = this.current.configIds[id]
    if (configId === undefined) throw refused()
    const order = ++this.optionsAsked
    try {
      const response = await this.connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId: this.nativeSessionId,
        configId,
        value,
      })
      // 后问的已经应答过了，这个就是旧的
      if (order < this.optionsAnswered) return false
      this.optionsAnswered = order
      return this.refresh(isRecord(response) ? response.configOptions : undefined)
    } catch (error) {
      if (error instanceof RequestError && error.code === INVALID_PARAMS) throw refused()
      throw error
    }
  }

  close(): Promise<void> {
    this.lifetime.abort('closed')
    this.closing ??= this.shutDown()
    return this.closing
  }

  private async shutDown(): Promise<void> {
    // 适配器先出了事的话，留下的命令由 reportLoss 结束
    const turn = this.losing ? undefined : this.turn
    for (const pending of this.approvals.values()) pending.respond(CANCELLED)
    this.approvals.clear()
    // 适配器先出了事的话，等剩下的输出和 error 都发完，这之前不能掐断连接
    await this.losing
    await this.connection.answersSent()
    await this.connection.close()
    await this.finishing
    await this.endCommands(turn)
    this.emit(this.translator.finishTools())
    this.execution?.close()
    this.events.end()
  }

  // 只在批准之后的第一个有效工具通知处等待目录，其间由流的背压保序。
  private async transition(execution: ToolExecution) {
    this.emit(this.translator.boundary())
    await execution.transition()
    this.translator.begin(execution.locator.scope)
  }
  private receive(update: unknown): void | Promise<void> {
    const execution = this.execution
    if (execution && this.turn && !this.finishing && execution.isPhaseStart(update))
      return this.transition(execution).then(() => this.apply(update))
    this.apply(update)
  }
  private apply(update: unknown) {
    const kind = isRecord(update) ? update.sessionUpdate : undefined
    if (isRecord(update) && kind === 'config_option_update') {
      if (!this.refresh(update.configOptions)) return
      this.emit([{ type: 'options_changed', options: this.options }])
      return
    }
    // 重放里的用户消息：上一个回合到头了，新的开始
    if (this.replay && isRecord(update) && kind === 'user_message_chunk') {
      this.emit(this.translator.boundary())
      this.beginTools(true)
      this.replay.userChunk(update)
      return
    }
    if ((!this.turn || this.finishing) && !this.replay && TURN_ONLY.has(kind)) {
      if (isRecord(update) && kind === 'tool_call_update') this.emit(this.translator.late(update))
      return
    }
    if (this.execution && !this.execution.locator.accept(update)) {
      if (kind === 'tool_call') this.emit(this.translator.toolGap(update))
      return
    }
    // 只看开始的这一条：后面的更新可能是之前的回合特意留在后台的
    if (kind === 'tool_call' && isRecord(update)) this.noteToolCall(update)
    // 只收到更新也可能有留下的服务，下一回合开始前要记下进程号。
    if (kind === 'tool_call_update' && this.turn) this.hadToolCalls = true
    const events = this.translator.update(update)
    const note = isRecord(update) ? update : undefined
    this.emit(events, note)
  }

  private noteToolCall({ toolCallId }: Record<string, unknown>): void {
    // 空的等于没有编号，翻译时也不认
    if (!this.turn || typeof toolCallId !== 'string' || !toolCallId) return
    this.hadToolCalls = true
    this.turn.toolCalls.add(toolCallId)
  }

  /** `cliGone`：只是 CLI 没了，适配器还在 */
  private adapterLost(cliGone?: string): void {
    if (this.lost.signal.aborted || this.closing) return
    this.lost.abort()
    this.withdrawAll()
    this.losing = this.reportLoss(cliGone)
  }

  private async reportLoss(cliGone: string | undefined): Promise<void> {
    // 进程先退出的话，管道里剩下的话都读完连接才会断
    if (cliGone === undefined) await this.connection.disconnected()
    // 连接也可能是单方面断的（比如一条消息超过 32 MiB），这时进程还在
    const reason = await this.connection.stopProcess()
    // 剩下的话里可能有回合的应答，到这里还没有的才是没结束
    await this.finishing
    await this.endCommands(this.turn)
    const message = cliGone ?? `adapter exited (${reason})`
    this.emit(this.translator.finishTools())
    this.execution?.close()
    this.emit([{ type: 'error', code: 'adapter_exited', message }])
    this.events.end()
  }

  /** 适配器已经没了，结束这个回合留下来的命令。不会抛出错误：会话总要能报告、能关掉 */
  private async endCommands(turn: Turn | undefined): Promise<void> {
    const { kind, toolCallEnv } = this.profile
    if (!turn?.before || toolCallEnv === undefined || turn.toolCalls.size === 0) return
    try {
      const count = await endLeftovers(
        this.connection.marker,
        toolCallEnv,
        turn.toolCalls,
        turn.before,
      )
      if (count > 0) this.log?.warn('commands left running', { agent: kind, count })
    } catch {
      this.log?.warn('cannot search for commands left running', { agent: kind })
    }
  }

  private finishTurn(result: TurnResult): void {
    // 请求已应答，等待异步路径核实时仍要拒绝新调用、审批和文字。
    this.finishing = this.flushTurn(result)
  }

  private async flushTurn(result: TurnResult): Promise<void> {
    this.withdrawAll()
    await this.translator.targetsChecked()
    const events = this.translator.turnEnd(result)
    if (this.execution) {
      this.emit(events.filter((e) => e.type !== 'turn_end'))
      for (const row of await this.execution.end()) this.activity(row)
      this.execution.close()
      this.execution = undefined
      events.splice(0, events.length, ...events.filter((e) => e.type === 'turn_end'))
    }
    // 关闭的时候回合正好做完了：还在跑的是特意留在后台的
    const completed = events.some((e) => e.type === 'turn_end' && e.reason === 'completed')
    if (completed) this.turn?.toolCalls.clear()
    this.turn = undefined
    this.finishing = undefined
    this.emit(events)
  }

  private async askPermission(params: unknown, signal: AbortSignal): Promise<PermissionResponse> {
    if (
      isRecord(params) &&
      params.sessionId === this.nativeSessionId &&
      this.execution?.isPhaseStart(params.toolCall)
    )
      await this.transition(this.execution)
    if (signal.aborted) return CANCELLED
    // 回合之外或者取消之后来的审批没人能回答
    if (
      !this.turn ||
      this.finishing ||
      this.turn.cancelled ||
      this.lost.signal.aborted ||
      this.closing
    ) {
      return Promise.resolve(CANCELLED)
    }
    if (!isRecord(params) || params.sessionId !== this.nativeSessionId)
      return Promise.resolve(CANCELLED)
    if (isRecord(params.toolCall)) this.noteToolCall(params.toolCall)
    const { events, shown, ...association } = this.translator.approval(params)
    const approvalNativeId = `approval-${++this.approvalCount}`
    this.emit(events)
    this.emit([
      shown
        ? { type: 'approval_requested', approvalNativeId, ...shown, ...association }
        : { type: 'approval_unreadable' },
    ])
    // 看不了的也一样等着：没有选项可答，收到取消的时候回给 agent
    return new Promise<PermissionResponse>((respond, reject) => {
      this.approvals.set(approvalNativeId, {
        ...(association.plan && { plan: true }),
        optionIds: (shown?.options ?? []).map((option) => option.optionId),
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

  private activity(row: ToolActivity) {
    if (row.ref.state === 'conflict') this.access.invalidate(row.callKey)
    this.translator.remember(row)
    this.events.push(row)
  }

  private emit(events: DriverEvent[], note?: Record<string, unknown>): void {
    for (const event of events) {
      if (this.replay) this.replay.add(event)
      else if (event.type === 'activity')
        this.activity(this.execution?.observe(event, note) ?? event)
      else this.events.push(event)
    }
  }
}

export function createAcpDriver(
  profile: AgentProfile,
  // responseTimeoutMs：开会话时适配器多久没有任何消息、改选项多久没应答就放弃
  opts: {
    responseTimeoutMs?: number
    versionTimeoutMs?: number
    signInTimeoutMs?: number
    log?: Logger
  } = {},
): AgentDriver {
  const versionMs = opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS
  const signInMs = opts.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS
  const responseMs = opts.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS
  const background = new Background(profile.kind, opts.log)
  const access = new ToolAccess(profile)

  async function listOptions(cwd: string, signal?: AbortSignal): Promise<SessionOptions> {
    await checkCli(profile, versionMs)
    signal?.throwIfAborted()
    const connection = new AdapterConnection(profile, cwd)
    const ask = async () => {
      await connection.initialize()
      const response = await connection.agent.request(methods.agent.session.options, { cwd })
      return toSessionOptions(response.configOptions)
    }
    try {
      const options = await connection.unlessSilent(responseMs, ask, signal)
      background.cleanUp(connection.close())
      return options
    } catch (error) {
      // 怎么没的要写进错误里，所以这里等它
      throw await connection.failure(error)
    }
  }

  return {
    blockedCommands: profile.blockedCommands,
    toolReaders: (status, signal) => background.track(access.capabilities(status, signal)),
    checkToolDetail: (ref, state) => access.check(ref, state),
    readToolDetail: (ref, state, deadline, signal) =>
      background.track(access.read(ref, state, deadline, signal)),
    detect: () => background.track(detectAgent(profile, { versionMs, signInMs }, background)),
    listOptions: (cwd, signal) => background.track(listOptions(cwd, signal)),
    async open({ cwd, nativeSessionId, options, replayHistory, skipRefusedOptions, signal }) {
      if (replayHistory && nativeSessionId === undefined) {
        throw new EdgeError('internal', 'there is no history without a session')
      }
      await checkCli(profile, versionMs)
      signal?.throwIfAborted()
      const session = new AcpSession(profile, cwd, access, responseMs, opts.log)
      await session.start({
        cwd,
        ...(nativeSessionId !== undefined && { nativeSessionId }),
        replayHistory: replayHistory ?? false,
        chosen: options ?? {},
        skipRefused: skipRefusedOptions ?? false,
        signal,
      })
      return session
    },
    close: () => background.finished(),
  }
}
