// 一个会话：打开和关掉它的适配器，把回合、改选项一件一件做完。这里不认识 ACP
import { randomUUID } from 'node:crypto'
import { Delivery } from './delivery.js'
import { LateResults } from './late-results.js'
import type { ToolActivity } from '../driver/types.js'
import type {
  AgentKind,
  ChosenOptions,
  ErrorCode,
  LiveEvent,
  OptionId,
  PromptParams,
  PromptResult,
  SessionOptions,
  SetOptionParams,
  SetOptionResult,
  UsageEvent,
} from '@nerveagents/protocol'
import type { Clock } from '../clock.js'
import type { AgentDriver, DriverEvent, DriverSession } from '../driver/types.js'
import { codeOf, EdgeError, PromptDeliveryUnknown } from '../errors.js'
import type { createRecovery } from '../recovery.js'
import type { Logger } from '../log.js'
import { hashPrompt, type RunningTurns } from '../store/running-turns.js'
import { clean, limitText, MAX_LABEL_BYTES } from './limits.js'
import { isCount, RETRY_MS, Turn, type RecordSink } from './turn.js'

const CANCEL_GRACE_MS = 10_000
/** 改选项要重开会话时，这么久还没打开就放弃。发消息没有这个时限，用户可以取消 */
const REOPEN_MS = 60_000
/** 前一项可能改变后面几项的可选值 */
const OPTION_ORDER: OptionId[] = ['model', 'effort', 'mode']

/** 这两个都不能抛出错误 */
export type LiveSink = { emit(sessionId: string, turnId: string, event: LiveEvent): void }

export type InfoSink = {
  emit(sessionId: string, info: { title?: string; options?: SessionOptions }): void
}

export interface SessionManagerDeps {
  recovery?: ReturnType<typeof createRecovery>
  drivers: Partial<Record<AgentKind, AgentDriver>>
  /** 目录能不能用，真实路径是什么。会话管理不认识允许范围 */
  checkDir(path: string): Promise<{ resolvedPath: string }>
  records: RecordSink
  live: LiveSink
  info: InfoSink
  runningTurns: RunningTurns
  clock: Clock
  /** 没有回合这么久之后关掉适配器 */
  idleMs: number
  /** 取消之后 agent 多久没结束就关掉适配器 */
  cancelGraceMs?: number
  log: Logger
}

/** 打开一个会话要知道的，`prompt` 和 `set_option` 都带齐了 */
type OpenInput = {
  agent: AgentKind
  cwd: string
  nativeSessionId: string | null
  options: ChosenOptions
  skipRefusedOptions?: boolean
  /** 最多打开这么久 */
  limitMs?: number
  operation: AbortController
}

interface Adapter {
  readonly driver: DriverSession
  /** 它在这个目录里干活，打开以后换不了 */
  readonly cwd: string
  /** 进程没了，它的事件也都处理完了；或者关不掉，不再管它了 */
  readonly gone: Promise<void>
  leave(): void
  /** 我们在关它 */
  closing?: Promise<void>
}

export function driverFor(
  { drivers }: Pick<SessionManagerDeps, 'drivers'>,
  agent: AgentKind,
): AgentDriver {
  const driver = drivers[agent]
  if (!driver) throw new EdgeError('agent_not_installed', 'this agent is not supported here')
  return driver
}

/** 有记录因为磁盘出错还没写进去，回合结束不了 */
const notRecorded = () => new EdgeError('storage_error', 'the turn could not be recorded yet')

/** 等 `work` 的结果，但 `signal` 一中止就抛出它的 `reason`，不再等 */
export async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let leave = () => {}
  const aborted = new Promise<never>((_, reject) => {
    leave = () => reject(signal.reason)
    signal.addEventListener('abort', leave)
  })
  try {
    return await Promise.race([work, aborted])
  } finally {
    signal.removeEventListener('abort', leave)
  }
}

/** 指令的结果还没有存好时，接手清标记的工作，返回 true */
export type DeferClear = (clear: () => Promise<void>) => boolean

export class Session {
  private adapter: Adapter | undefined
  /** 占着会话的回合：从收到消息起，到结尾写成（或者没能开始）为止 */
  private current:
    { turnId: string; operation: AbortController; deferClear?: DeferClear } | undefined
  /** 交出去了、结尾还没写成的回合 */
  private turn: Turn | undefined
  private delivery: Delivery | undefined
  private readonly late: LateResults
  private readonly afterEnd: ToolActivity[] = []
  private execution: string | undefined
  private stopping = false
  private operations: Promise<unknown> = Promise.resolve()
  private waiting = 0
  /** 还能叫停的操作：在排队的，和正在做的。消息交出去以后就归 `turn` 管 */
  private readonly stoppable = new Set<AbortController>()
  private stopIdle: () => void = () => {}
  /** 最近一次清标记。有值就是还没清掉 */
  private clearing: Promise<void> | undefined
  private clearingTurnId: string | undefined
  private stopRetry: () => void = () => {}

  private watching = false
  private lastTurnId: string | undefined
  private usage: UsageEvent | undefined
  /** 上次报过的，一样就不再报 */
  private reported: { title?: string; options?: string } = {}

  constructor(
    private readonly id: string,
    private readonly deps: SessionManagerDeps,
    /** 没人用它了。忘掉的只是最近一次用量 */
    private readonly forget: () => void,
  ) {
    this.late = new LateResults(id, deps, () => this.forgetIfUnused())
  }

  get runningTurnId(): string | undefined {
    return this.current?.turnId
  }

  get isOpen(): boolean {
    return this.adapter !== undefined
  }

  // ---- 外面来的操作 ----

  async prompt(
    p: PromptParams,
    deferClear?: DeferClear,
    commandId?: string,
  ): Promise<PromptResult> {
    if (this.current) {
      throw this.turn?.stuck
        ? notRecorded()
        : new EdgeError('turn_in_progress', 'a turn is running')
    }
    if (this.late.stalled) throw notRecorded()
    if (p.trackTools) {
      if (!commandId) throw new EdgeError('invalid_request', 'missing command identity')
      this.deps.records.assertReady?.(this.id)
    }
    const operation = new AbortController()
    const current = { turnId: p.turnId, operation, ...(deferClear && { deferClear }) }
    this.current = current
    this.lastTurnId = p.turnId
    try {
      return await this.enqueue(async () => {
        const checked = await this.checkDir(p, operation.signal)
        return this.withAdapter({ ...checked, operation }, (driver) =>
          this.handOver(driver, checked, operation, commandId),
        )
      }, operation)
    } catch (error) {
      // 取消时已经让出来了，现在占着的可能是下一条消息
      if (this.current === current) this.release()
      throw error
    }
  }

  cancel(turnId: string): void {
    if (this.current?.turnId !== turnId) {
      throw new EdgeError('no_turn_in_progress', 'this turn is not running')
    }
    if (this.delivery) return this.delivery.cancel()
    if (this.turn?.turnId === turnId) {
      // 磁盘一出错就已经在取消了，再取消一次什么也改变不了
      if (this.turn.stuck) throw notRecorded()
      this.turn.cancel()
      return
    }
    const { operation } = this.current
    // 马上让出来，不等它收拾完
    this.current = undefined
    operation.abort(new EdgeError('no_turn_in_progress', 'cancelled before it was handed over'))
  }

  rejectApproval(turnId: string, approvalId: string): void {
    if (this.turn?.turnId === turnId) this.turn.rejectApproval(approvalId)
  }

  answer(approvalId: string, optionId: string, commandId?: string): void | Promise<void> {
    if (!this.turn) throw new EdgeError('approval_not_pending', 'the approval is not pending')
    return this.turn.answer(approvalId, optionId, commandId)
  }

  async setOption(p: SetOptionParams): Promise<SetOptionResult> {
    const { option, value } = p
    const operation = new AbortController()
    const input = {
      ...p,
      options: { ...p.options, [option]: value },
      skipRefusedOptions: true,
      limitMs: REOPEN_MS,
      operation,
    }
    const change = async (driver: DriverSession) => {
      await this.change(driver, option, value, operation.signal)
      this.reportChange({ options: driver.options })
      return { options: driver.options }
    }
    return this.enqueue(
      async () => this.withAdapter(await this.checkDir(input, operation.signal), change),
      operation,
    )
  }

  async close(): Promise<void> {
    this.stopping = true
    const { turn } = this
    turn?.abandon()
    this.current?.operation.abort(new EdgeError('no_turn_in_progress', 'the session was closed'))
    this.stopOperations(new EdgeError('session_not_found', 'the session was closed'))
    this.current = undefined
    // 会话已经删掉了，不会再有人来说不看了
    this.watching = false
    await this.enqueue(async () => {
      await this.closeAdapter()
      await turn?.settled
      await this.late.close()
      this.turn = undefined
      await this.clearing
      this.stopRetry()
      await this.clearMark()
      if (this.clearing) throw new EdgeError('storage_error', 'the mark could not be cleared')
    })
  }

  async stop(reason: unknown): Promise<void> {
    this.stopping = true
    this.delivery?.cancel()
    this.turn?.forceEnd('interrupted')
    this.turn?.hurry()
    this.stopOperations(reason)
    void this.closeAdapter()
    await this.enqueue(async () => {
      await this.closeAdapter()
      this.turn?.hurry()
      await this.turn?.settled
      await this.late.close()
      await this.clearing
      if (!this.clearing) return
      // 最后再试一次，还不行就把标记留给下次启动
      this.stopRetry()
      await this.clearMark(true, this.clearingTurnId)
      this.stopRetry()
    })
  }

  setWatching(on: boolean): void {
    this.watching = on
    if (!on) return this.forgetIfUnused()
    for (const event of this.turn?.unfinished() ?? []) this.live(event)
    if (this.usage) this.live(this.usage)
  }

  // ---- 打开、交出消息、关掉 ----

  /**
   * 同一个会话的操作按到达的顺序一个接一个做。`operation` 中止时，不管在排队还是做到了哪一步，
   * 都马上抛出它的 `reason`；还没轮到的不做了，正在做的收拾好了才轮到下一个
   */
  private enqueue<T>(task: () => Promise<T>, operation?: AbortController): Promise<T> {
    this.waiting++
    if (operation) this.stoppable.add(operation)
    const done = this.operations.then(async () => {
      this.stopIdle()
      try {
        operation?.signal.throwIfAborted()
        return await task()
      } catch (error) {
        if (error instanceof EdgeError && error.code === 'option_invalid' && error.available) {
          this.report({ options: error.available })
        }
        throw error
      } finally {
        if (operation) this.stoppable.delete(operation)
        this.waiting--
        this.watchIdle()
      }
    })
    this.operations = done.catch(() => {})
    return operation ? unlessAborted(done, operation.signal) : done
  }

  private stopOperations(reason: unknown): void {
    for (const operation of this.stoppable) operation.abort(reason)
  }

  /** 换成真实路径。适配器已经开着也要查：目录可能已经不在了，或者现在指到了别处 */
  private async checkDir<T extends { cwd: string }>(p: T, signal: AbortSignal): Promise<T> {
    // 被叫停就不等了：它什么也没改，过一会儿自己就结束
    const { resolvedPath } = await unlessAborted(this.deps.checkDir(p.cwd), signal)
    return { ...p, cwd: resolvedPath }
  }

  /** 用适配器做一件事。它刚好已经退出了的话，等它收拾完，重开一次再做 */
  private async withAdapter<T>(
    input: OpenInput,
    use: (driver: DriverSession) => Promise<T>,
  ): Promise<T> {
    if (this.deps.recovery?.busy(this.id)) throw notRecorded()
    const adapter = await this.open(input)
    try {
      return await use(adapter.driver)
    } catch (error) {
      if (codeOf(error) !== 'adapter_exited') throw error
      await adapter.gone
    }
    return use((await this.open(input)).driver)
  }

  private async open(input: OpenInput): Promise<Adapter> {
    const { agent, cwd, nativeSessionId, options, skipRefusedOptions, limitMs, operation } = input
    const { signal } = operation
    // 目录现在在别处了，要换一个。回合做到一半的不换：改选项和目录无关，下一条消息再换
    const moved = this.adapter && this.adapter.cwd !== cwd && !this.turn
    // 旧的进程没了才能开新的
    if (moved || this.adapter?.closing) await this.closeAdapter()
    signal.throwIfAborted()
    if (this.adapter) return this.adapter
    // 适配器一直有动静却不应答的话，驱动不会放弃
    const tooLong = () =>
      operation.abort(new EdgeError('adapter_exited', 'the adapter took too long to open'))
    const stopLimit = limitMs === undefined ? () => {} : this.deps.clock.after(limitMs, tooLong)
    let driver: DriverSession
    try {
      driver = await driverFor(this.deps, agent).open({
        cwd,
        ...(nativeSessionId !== null && { nativeSessionId }),
        options,
        ...(skipRefusedOptions && { skipRefusedOptions }),
        signal,
      })
    } finally {
      stopLimit()
    }
    let leave = () => {}
    const gone = new Promise<void>((resolve) => (leave = resolve))
    const adapter: Adapter = { driver, cwd, gone, leave }
    this.adapter = adapter
    void this.listen(adapter)
    this.deps.log.info('session opened', { sessionId: this.id })
    this.report({ options: driver.options })
    signal.throwIfAborted()
    return adapter
  }

  /**
   * 改一项，已经是这个值就不用改。没有应答的适配器不能接着用：被叫停了，或者驱动等到了时限，
   * 都关掉它，下次重开。有回合在进行时例外，等回合做完
   */
  private async change(
    driver: DriverSession,
    option: OptionId,
    value: string,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted()
    if (driver.options[option]?.current === value) return
    try {
      await unlessAborted(driver.setOption(option, value), signal)
    } catch (error) {
      const timedOut = codeOf(error) === 'internal' && !this.turn
      if (signal.aborted || timedOut) void this.closeAdapter()
      throw error
    }
  }

  private async handOver(
    driver: DriverSession,
    p: PromptParams,
    operation: AbortController,
    commandId?: string,
  ): Promise<PromptResult> {
    const { signal } = operation
    // 刚打开的已经设好了；本来就开着的，这条消息带的选项可能不一样
    for (const id of OPTION_ORDER) {
      const value = p.options[id]
      if (value !== undefined) await this.change(driver, id, value, signal)
    }
    this.reportChange({ options: driver.options })
    await this.clearing
    signal.throwIfAborted()

    const { nativeSessionId } = driver
    const { turnId, agent, cwd, options, lastSeq } = p
    const mark = { turnId, agent, cwd, nativeSessionId, options, lastSeq }
    // 旧回合的恢复标记不能被新请求覆盖，也不能在新请求出错时顺手清掉。
    const previous = this.deps.runningTurns.all().find((t) => t.sessionId === this.id)
    if (previous && (previous.tracking || previous.legacy || p.trackTools)) throw notRecorded()
    // 拒绝接活时保留原回合的重试，只有准备写新标记才停止。
    this.stopRetry()
    if (p.trackTools && commandId) return this.track(driver, p, operation, commandId)
    // 旧模式允许用下一轮覆盖已结束的标记。万一写不成，仍需重试上轮的清理。
    let clearTurn = previous?.turnId ?? turnId
    try {
      await this.deps.runningTurns.mark(this.id, { ...mark, promptHash: hashPrompt(p.text) })
      clearTurn = turnId
      signal.throwIfAborted()
      const turn = this.newTurn(driver, p)
      driver.prompt(p.text)
      this.turn = turn
      this.clearing = undefined
      // 从这里起不能再说没有执行
      this.stoppable.delete(operation)
    } catch (error) {
      await this.clearMark(false, clearTurn)
      throw error
    }
    this.deps.log.info('turn started', { sessionId: this.id, turnId })
    return { nativeSessionId }
  }

  private async track(
    driver: DriverSession,
    p: PromptParams,
    operation: AbortController,
    commandId: string,
  ): Promise<PromptResult> {
    const { turnId, agent, cwd, options, lastSeq } = p
    const { nativeSessionId } = driver
    const { runningTurns, records, clock } = this.deps
    const executionId = randomUUID()
    const { signal } = operation
    try {
      const before = driver.prepareTools ? await driver.prepareTools(executionId, signal) : null
      signal.throwIfAborted()
      await runningTurns.mark(this.id, {
        turnId,
        agent,
        cwd,
        options,
        lastSeq,
        nativeSessionId,
        promptHash: hashPrompt(p.text),
        tracking: {
          commandId,
          executionId,
          delivery: 'prepared',
          ...(before !== undefined && { before }),
        },
      })
      signal.throwIfAborted()
      await runningTurns.advance(this.id, turnId, 'attempting')
      signal.throwIfAborted()
    } catch (error) {
      // 丢弃本次为驱动准备的执行实例，不能串到下一次派活。
      void this.closeAdapter()
      await this.clearMark(false, turnId)
      throw error
    }
    const pending = new Delivery(driver, executionId)
    this.delivery = pending
    this.stoppable.delete(operation)
    try {
      driver.prompt(p.text)
    } catch {
      this.delivery = undefined
      this.recoverAfterClose(turnId, false)
      // 可能已发出，withAdapter 不能自动再来一次。
      throw new PromptDeliveryUnknown(nativeSessionId)
    }
    try {
      await runningTurns.advance(this.id, turnId, 'delivered')
      await records.append(
        this.id,
        {
          kind: 'tool_tracking',
          eventId: randomUUID(),
          turnId,
          at: new Date(clock.now()).toISOString(),
          body: { mode: 'enabled' },
        },
        lastSeq,
      )
    } catch (error) {
      // 接收已知。写失败后停止原执行，保留最后可证实的标记。恢复过程按原指令对账。
      this.delivery = undefined
      pending.cancel()
      this.recoverAfterClose(turnId, true)
      this.log('turn delivery not stored', { turnId, code: codeOf(error) })
      this.release()
      return { nativeSessionId }
    }
    this.delivery = undefined
    if (signal.aborted) return { nativeSessionId }
    const turn = this.newTurn(driver, p, executionId)
    this.turn = turn
    this.execution = executionId
    this.clearing = undefined
    this.deps.log.info('turn started', { sessionId: this.id, turnId })
    if (pending.cancelled) turn.cancel(true)
    for (const event of pending.events) {
      if (pending.overflow && event.type === 'turn_end') continue
      this.handle(event, driver)
    }
    if (pending.overflow) {
      turn.recordingFailed(pending.cancelled)
      const last = pending.events.at(-1)
      if (last?.type === 'turn_end') turn.handle(last)
    }
    if (this.stopping) turn.forceEnd('interrupted')
    if (this.adapter?.driver !== driver) turn.adapterGone(undefined)
    return { nativeSessionId }
  }

  private recoverAfterClose(turnId: string, received: boolean) {
    const closed = this.closeAdapter()
    if (!this.stopping)
      this.deps.recovery?.schedule(this.id, turnId, received, closed, this.current?.deferClear)
  }

  private newTurn(driver: DriverSession, p: PromptParams, executionId?: string): Turn {
    const { records, runningTurns, clock, log, cancelGraceMs = CANCEL_GRACE_MS } = this.deps
    return new Turn(
      {
        ...{ records, runningTurns, clock, log, cancelGraceMs },
        live: (event) => this.live(event),
        closeAdapter: () => void this.closeAdapter(),
        remember: (row: ToolActivity) => this.late.remember(p.turnId, row),
        ended: () => {
          this.execution = undefined
          for (const event of this.afterEnd.splice(0)) this.late.receive(event)
          this.turn = undefined
          // 首个回合可能比指令结果写得快。等确认时下一回合可能已经开始，只能清这一个。
          const clear = () =>
            executionId ? this.clearMark(false, p.turnId) : runningTurns.clear(this.id, p.turnId)
          if (!this.current?.deferClear?.(clear)) void this.clearMark(false, p.turnId)
          this.release()
        },
      },
      driver,
      p,
      executionId,
    )
  }

  private release(): void {
    this.current = undefined
    this.watchIdle()
  }

  /** 清掉标记。清不掉就隔一会儿再试，直到清掉，或者写了新的 */
  private clearMark(again = false, turnId?: string): Promise<void> {
    this.clearingTurnId = turnId
    this.clearing = this.deps.runningTurns.clear(this.id, turnId).then(
      () => {
        this.clearing = undefined
        this.forgetIfUnused()
      },
      (error: unknown) => {
        // 重试期间不反复记
        if (!again) this.log('mark not cleared', { code: codeOf(error) })
        this.stopRetry = this.deps.clock.after(RETRY_MS, () => void this.clearMark(true, turnId))
      },
    )
    return this.clearing
  }

  /** 返回时进程没了，事件也处理完了。不会抛出错误 */
  private async closeAdapter(): Promise<void> {
    const { adapter } = this
    if (!adapter) return
    adapter.closing ??= adapter.driver.close().catch((error: unknown) => {
      this.log('adapter not closed', { code: codeOf(error) })
      // 回合和排着的操作不能一直等它
      this.lose(adapter)
    })
    await adapter.gone
  }

  private lose(adapter: Adapter, error?: { code: ErrorCode; message: string }): void {
    if (this.adapter !== adapter) return
    this.adapter = undefined
    this.turn?.adapterGone(error)
    adapter.leave()
    this.watchIdle()
  }

  /** 没有回合、也没有操作在做的时候：适配器开着就开始计时，没开着就不用留着这个会话 */
  private watchIdle(): void {
    this.stopIdle()
    if (!this.adapter || this.current || this.waiting > 0) return this.forgetIfUnused()
    this.stopIdle = this.deps.clock.after(this.deps.idleMs, () => {
      void this.enqueue(async () => {
        if (!this.current) await this.closeAdapter()
      })
    })
  }

  private forgetIfUnused(): void {
    const busy =
      this.adapter ||
      this.current ||
      this.turn ||
      this.waiting > 0 ||
      this.clearing ||
      this.late.busy
    if (!busy && !this.watching) this.forget()
  }

  // ---- 驱动来的事件 ----

  private async listen(adapter: Adapter): Promise<void> {
    let error: { code: ErrorCode; message: string } | undefined
    try {
      for await (const event of adapter.driver.events) {
        // 关不掉，已经不管它了
        if (this.adapter !== adapter) return
        if (event.type === 'error') error = event
        else this.handle(event, adapter.driver)
      }
    } catch (thrown) {
      if (this.adapter !== adapter) return
      // 我们自己没想到的错，只影响这一个会话：关掉适配器，按它没了收尾
      this.log('event not handled', { code: codeOf(thrown) })
      void this.closeAdapter()
      await adapter.closing
    }
    const { code, message: reason } = error ?? {}
    if (!adapter.closing) this.log('adapter exited', { code, reason })
    this.lose(adapter, error)
  }

  private handle(event: DriverEvent, driver: DriverSession): void {
    if (event.type === 'activity' && event.late) {
      if (this.delivery?.executionId === event.executionId) return this.delivery.enqueue(event)
      if (event.executionId === this.execution && this.afterEnd.length < 2048)
        this.afterEnd.push(structuredClone(event))
      else this.late.receive(event)
      return
    }
    if (this.delivery?.driver === driver) return this.delivery.enqueue(event)
    switch (event.type) {
      case 'options_changed':
        // 事件可能是积压下来的，以驱动现在的整套为准
        return this.reportChange({ options: driver.options })
      case 'title_changed': {
        const title = limitText(clean(event.title), MAX_LABEL_BYTES)
        if (title) this.reportChange({ title })
        return
      }
      case 'usage': {
        const { used, size } = event
        if (!isCount(used) || !isCount(size)) return
        this.usage = { kind: 'usage', used, size }
        return this.live(this.usage)
      }
      default:
        this.turn?.handle(event)
    }
  }

  private live(event: LiveEvent): void {
    if (this.watching && this.lastTurnId !== undefined) {
      this.deps.live.emit(this.id, this.lastTurnId, event)
    }
  }

  private report(info: { title?: string; options?: SessionOptions }): void {
    if (info.title !== undefined) this.reported.title = info.title
    if (info.options) this.reported.options = JSON.stringify(info.options)
    this.deps.info.emit(this.id, info)
  }

  private reportChange(info: { title: string } | { options: SessionOptions }): void {
    const same =
      'title' in info
        ? info.title === this.reported.title
        : JSON.stringify(info.options) === this.reported.options
    if (!same) this.report(info)
  }

  private log(message: string, fields: Record<string, string | undefined>): void {
    this.deps.log.warn(message, { sessionId: this.id, ...fields })
  }
}
