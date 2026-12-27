// 管所有会话：打开和关掉适配器，保证一个会话同一时间只有一个回合。这里不认识 ACP
import type {
  AgentKind,
  ChosenOptions,
  ErrorCode,
  ListOptionsParams,
  ListOptionsResult,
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
import { codeOf, EdgeError } from '../errors.js'
import type { Logger } from '../log.js'
import type { RunningTurns } from '../store/running-turns.js'
import { clean, limitText } from './limits.js'
import { isCount, Turn, type RecordSink } from './turn.js'

export type { RecordSink }

const CANCEL_GRACE_MS = 10_000
/** 前一项可能改变后面几项的可选值 */
const OPTION_ORDER: OptionId[] = ['model', 'effort', 'mode']

/** 这两个都不能抛出错误 */
export type LiveSink = { emit(sessionId: string, turnId: string, event: LiveEvent): void }

export type InfoSink = {
  emit(sessionId: string, info: { title?: string; options?: SessionOptions }): void
}

export interface SessionManagerDeps {
  drivers: Partial<Record<AgentKind, AgentDriver>>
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

export interface SessionManager {
  /** 消息交给 agent 之后就返回，不等回合结束 */
  prompt(p: PromptParams): Promise<PromptResult>
  cancel(sessionId: string, turnId: string): Promise<void>
  answerApproval(sessionId: string, approvalId: string, optionId: string): Promise<void>
  setOption(p: SetOptionParams): Promise<SetOptionResult>
  /** 会话已被删除：不再写它的记录，进程没了才返回 */
  closeSession(sessionId: string): Promise<void>
  setWatching(sessionId: string, on: boolean): void
  listOptions(p: ListOptionsParams): Promise<ListOptionsResult>
  runningTurns(): { sessionId: string; turnId: string }[]
  /** 进行中的回合记为 interrupted，关掉所有适配器。之后的调用都拒绝 */
  stop(): Promise<void>
}

/** 打开一个会话要知道的，`prompt` 和 `set_option` 都带齐了 */
type OpenInput = {
  agent: AgentKind
  cwd: string
  nativeSessionId: string | null
  options: ChosenOptions
  skipRefusedOptions?: boolean
  signal: AbortSignal
}

interface Adapter {
  readonly driver: DriverSession
  /** 进程没了，它的事件也都处理完了 */
  readonly gone: Promise<void>
  closing: boolean
}

function driverFor(deps: SessionManagerDeps, agent: AgentKind): AgentDriver {
  const driver = deps.drivers[agent]
  if (!driver) throw new EdgeError('agent_not_installed', 'this agent is not supported here')
  return driver
}

class Session {
  private adapter: Adapter | undefined
  /** 占着会话的回合：从收到消息起，到结尾写成（或者没能开始）为止 */
  private current: { turnId: string; opening: AbortController } | undefined
  /** 最近一个交出去了的回合。它写完结尾之后可能还在清标记 */
  private turn: Turn | undefined
  private operations: Promise<unknown> = Promise.resolve()
  private waiting = 0
  private stopIdle: () => void = () => {}

  private watching = false
  private lastTurnId: string | undefined
  private usage: UsageEvent | undefined
  /** 上次报过的，一样就不再报 */
  private reported: { title?: string; options?: string } = {}

  constructor(
    private readonly id: string,
    private readonly deps: SessionManagerDeps,
    /** 程序要退出了 */
    private readonly stopping: AbortSignal,
  ) {}

  get runningTurnId(): string | undefined {
    return this.current?.turnId
  }

  /** 忘掉它也不会丢东西 */
  get unused(): boolean {
    return !this.adapter && !this.current && this.waiting === 0
  }

  // ---- 外面来的操作 ----

  async prompt(p: PromptParams): Promise<PromptResult> {
    if (this.current) {
      throw this.turn?.stuck
        ? new EdgeError('storage_error', 'the last turn could not be recorded yet')
        : new EdgeError('turn_in_progress', 'a turn is running')
    }
    const current = { turnId: p.turnId, opening: new AbortController() }
    this.current = current
    this.lastTurnId = p.turnId
    const signal = AbortSignal.any([this.stopping, current.opening.signal])
    try {
      return await this.enqueue(() =>
        this.withAdapter({ ...p, signal }, (driver) => this.handOver(driver, p, signal)),
      )
    } catch (error) {
      this.release()
      throw error
    }
  }

  cancel(turnId: string): void {
    if (this.current?.turnId !== turnId) {
      throw new EdgeError('no_turn_in_progress', 'this turn is not running')
    }
    if (this.turn?.turnId === turnId) this.turn.cancel()
    else this.giveUpOpening('cancelled before the message was handed over')
  }

  answer(approvalId: string, optionId: string): void {
    if (!this.turn) throw new EdgeError('approval_not_pending', 'the approval is not pending')
    this.turn.answer(approvalId, optionId)
  }

  async setOption(p: SetOptionParams): Promise<SetOptionResult> {
    const { option, value } = p
    const input = {
      ...p,
      options: { ...p.options, [option]: value },
      skipRefusedOptions: true,
      signal: this.stopping,
    }
    return this.enqueue(() =>
      this.withAdapter(input, async (driver) => {
        // 重开时已经用上新值的，不用再设
        if (driver.options[option]?.current !== value) await driver.setOption(option, value)
        this.reportChange({ options: driver.options })
        return { options: driver.options }
      }),
    )
  }

  async close(): Promise<void> {
    this.giveUpOpening('the session was closed')
    const { turn } = this
    turn?.abandon()
    if (turn && this.current?.turnId === turn.turnId) this.release()
    await this.enqueue(async () => {
      await this.closeAdapter()
      await turn?.settled
      this.turn = undefined
      await this.deps.runningTurns.clear(this.id)
    })
  }

  /** 打开中的由 `stopping` 叫停 */
  async stop(): Promise<void> {
    this.turn?.forceEnd('interrupted')
    this.turn?.hurry()
    void this.closeAdapter()
    await this.enqueue(async () => {
      await this.closeAdapter()
      await this.turn?.settled
    })
  }

  setWatching(on: boolean): void {
    this.watching = on
    if (!on) return
    for (const event of this.turn?.unfinished() ?? []) this.live(event)
    if (this.usage) this.live(this.usage)
  }

  // ---- 打开、交出消息、关掉 ----

  /** 同一个会话的操作按到达的顺序一个接一个做 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    this.waiting++
    const done = this.operations.then(async () => {
      this.stopIdle()
      try {
        return await task()
      } catch (error) {
        if (error instanceof EdgeError && error.code === 'option_invalid' && error.available) {
          this.report({ options: error.available })
        }
        throw error
      } finally {
        this.waiting--
        this.watchIdle()
      }
    })
    this.operations = done.catch(() => {})
    return done
  }

  /** 用适配器做一件事。它刚好已经退出了的话，等它收拾完，重开一次再做 */
  private async withAdapter<T>(
    input: OpenInput,
    use: (driver: DriverSession) => Promise<T>,
  ): Promise<T> {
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
    const { agent, cwd, nativeSessionId, options, skipRefusedOptions, signal } = input
    // 旧的进程没了才能开新的
    if (this.adapter?.closing) await this.adapter.gone
    signal.throwIfAborted()
    if (this.adapter) return this.adapter
    const driver = await driverFor(this.deps, agent).open({
      cwd,
      ...(nativeSessionId !== null && { nativeSessionId }),
      options,
      ...(skipRefusedOptions && { skipRefusedOptions }),
      signal,
    })
    const adapter = { driver, closing: false, gone: Promise.resolve() }
    this.adapter = adapter
    adapter.gone = this.listen(adapter)
    this.deps.log.info('session opened', { sessionId: this.id })
    this.report({ options: driver.options })
    signal.throwIfAborted()
    return adapter
  }

  private async handOver(
    driver: DriverSession,
    p: PromptParams,
    signal: AbortSignal,
  ): Promise<PromptResult> {
    // 刚打开的已经设好了；本来就开着的，这条消息带的选项可能不一样
    for (const id of OPTION_ORDER) {
      const value = p.options[id]
      if (value !== undefined && driver.options[id]?.current !== value) {
        await driver.setOption(id, value)
      }
    }
    this.reportChange({ options: driver.options })
    signal.throwIfAborted()
    // 上一个回合还在清标记的话，不用它清了：新的标记会盖掉旧的
    this.turn?.abandon()
    await this.turn?.settled

    const { nativeSessionId } = driver
    const { turnId, agent, cwd, options, lastSeq } = p
    const { runningTurns } = this.deps
    try {
      await runningTurns.mark(this.id, { turnId, agent, cwd, nativeSessionId, options, lastSeq })
      signal.throwIfAborted()
      const turn = this.newTurn(driver, p)
      driver.prompt(p.text)
      this.turn = turn
    } catch (error) {
      // 清不掉也不要紧：下一个标记会盖掉它，恢复时中心也认得出这个回合早就结束了
      await runningTurns.clear(this.id).catch((failure: unknown) => {
        this.log('mark not cleared', { turnId, code: codeOf(failure) })
      })
      throw error
    }
    this.deps.log.info('turn started', { sessionId: this.id, turnId })
    return { nativeSessionId }
  }

  private newTurn(driver: DriverSession, p: PromptParams): Turn {
    const { records, runningTurns, clock, log, cancelGraceMs = CANCEL_GRACE_MS } = this.deps
    return new Turn(
      {
        ...{ records, runningTurns, clock, log, cancelGraceMs },
        live: (event) => this.live(event),
        closeAdapter: () => void this.closeAdapter(),
        ended: () => this.release(),
      },
      driver,
      p,
    )
  }

  /** 回合还没交出去时才有用 */
  private giveUpOpening(why: string): void {
    this.current?.opening.abort(new EdgeError('no_turn_in_progress', why))
  }

  private release(): void {
    this.current = undefined
    this.watchIdle()
  }

  /** 返回时进程没了，事件也处理完了 */
  private async closeAdapter(): Promise<void> {
    const { adapter } = this
    if (!adapter) return
    adapter.closing = true
    await adapter.driver.close()
    await adapter.gone
  }

  /** 没有回合、也没有操作在做的时候开始计时 */
  private watchIdle(): void {
    this.stopIdle()
    if (!this.adapter || this.current || this.waiting > 0) return
    this.stopIdle = this.deps.clock.after(this.deps.idleMs, () => {
      void this.enqueue(async () => {
        if (!this.current) await this.closeAdapter()
      })
    })
  }

  // ---- 驱动来的事件 ----

  private async listen(adapter: Adapter): Promise<void> {
    let error: { code: ErrorCode; message: string } | undefined
    for await (const event of adapter.driver.events) {
      if (event.type === 'error') error = event
      else this.handle(event, adapter.driver)
    }
    this.adapter = undefined
    this.stopIdle()
    const { code, message: reason } = error ?? {}
    if (!adapter.closing) this.log('adapter exited', { code, reason })
    this.turn?.adapterGone(error)
  }

  private handle(event: DriverEvent, driver: DriverSession): void {
    switch (event.type) {
      case 'options_changed':
        // 事件可能是积压下来的，以驱动现在的整套为准
        return this.reportChange({ options: driver.options })
      case 'title_changed': {
        const title = limitText(clean(event.title))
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

export function createSessionManager(deps: SessionManagerDeps): SessionManager {
  const sessions = new Map<string, Session>()
  const stopping = new AbortController()
  const { signal } = stopping
  /** 正在取选项的，停止时要等它们的进程没了 */
  const listing = new Set<Promise<unknown>>()
  let stopped: Promise<void> | undefined

  function sessionOf(sessionId: string): Session {
    let session = sessions.get(sessionId)
    if (!session) {
      session = new Session(sessionId, deps, signal)
      sessions.set(sessionId, session)
    }
    return session
  }

  // 都写成 async：抛出的错误一律从返回的 Promise 里出来
  return {
    async prompt(p) {
      signal.throwIfAborted()
      return sessionOf(p.sessionId).prompt(p)
    },

    async cancel(sessionId, turnId) {
      const session = sessions.get(sessionId)
      if (!session) throw new EdgeError('no_turn_in_progress', 'this turn is not running')
      session.cancel(turnId)
    },

    async answerApproval(sessionId, approvalId, optionId) {
      const session = sessions.get(sessionId)
      if (!session) throw new EdgeError('approval_not_pending', 'the approval is not pending')
      session.answer(approvalId, optionId)
    },

    async setOption(p) {
      signal.throwIfAborted()
      return sessionOf(p.sessionId).setOption(p)
    },

    async closeSession(sessionId) {
      const session = sessions.get(sessionId)
      if (!session) return
      await session.close()
      if (session.unused) sessions.delete(sessionId)
    },

    setWatching(sessionId, on) {
      if (on) sessionOf(sessionId).setWatching(true)
      else sessions.get(sessionId)?.setWatching(false)
    },

    async listOptions({ agent, cwd }) {
      signal.throwIfAborted()
      const asked = driverFor(deps, agent).listOptions(cwd, signal)
      listing.add(asked)
      try {
        return { options: await asked }
      } finally {
        listing.delete(asked)
      }
    },

    runningTurns: () =>
      [...sessions].flatMap(([sessionId, { runningTurnId: turnId }]) =>
        turnId === undefined ? [] : [{ sessionId, turnId }],
      ),

    stop() {
      stopped ??= (async () => {
        stopping.abort(new EdgeError('command_undelivered', 'the edge program is stopping'))
        await Promise.all([
          ...[...sessions.values()].map((session) => session.stop()),
          Promise.allSettled(listing),
        ])
      })()
      return stopped
    },
  }
}
