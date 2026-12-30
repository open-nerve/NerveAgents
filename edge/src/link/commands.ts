// 中心来的指令：每条只做一次，同一个会话按到达的先后开始，结果写进本机才发。
// 重连后和中心对账，答复里的每一条都要是真的：说了没见过的，以后也不会做
import type {
  Command,
  ErrorCode,
  ListOptionsParams,
  ListOptionsResult,
  OptionId,
  SeenCommand,
} from '@nerveagents/protocol'
import type { Clock } from '../clock.js'
import { codeOf, EdgeError, PromptDeliveryUnknown } from '../errors.js'
import type { Logger } from '../log.js'
import type { SessionManager, SessionManagerDeps } from '../session/session-manager.js'
import { RETRY_MS } from '../session/turn.js'
import type { CommandStore, StoredResult } from '../store/commands.js'
import { isId, keyedQueue } from '../store/files.js'
import { toStates } from './batches.js'
import type { Uplink } from './uplink.js'

/** 连接直接调这些，都不能抛出错误 */
export interface CommandHandler {
  /** 启动时已知、但没写成的结果。写好或中心确认后才做收尾 */
  retryResult(commandId: string, result: StoredResult, settled?: () => Promise<void>): void
  received(c: Command): void
  /** 连上之后中心问的第一句。答完之前，这条连接上不发结果 */
  pending(ids: string[]): void
  acked(commandId: string): void
  gone(sessionId: string): void
  watch(sessionId: string, on: boolean): void
  /** 给上行的 `rewatch` 用：中心还在看这个会话才重报 */
  rewatch(sessionId: string): void
  offline(): void
  /** 之后收到的都不理。返回时已经开始的都有了结果 */
  stop(): Promise<void>
}

/** 磁盘写不进去也要做：用户靠它们让事情停下来 */
const ALWAYS: Command['kind'][] = ['cancel', 'answer_approval', 'close_session']

/** 先创建的指令有时断线后才补发。按本机改好选项的次序对账，别的结果留在原位 */
function orderOptions(results: SeenCommand[], order: ReadonlyMap<string, number>): SeenCommand[] {
  const options = results.filter((one) => order.has(one.commandId))
  if (options.length < 2) return results
  options.sort((a, b) => order.get(a.commandId)! - order.get(b.commandId)!)
  let next = 0
  return results.map((one) => (order.has(one.commandId) ? options[next++]! : one))
}

/** 收到了、结果还没有写进本机的一条 */
interface Pending {
  readonly commandId: string
  /** 本次运行收到的才有，重启后补的结果没有指令原文 */
  readonly command?: Command
  /** 开始记下了。在这之前断线就作废 */
  begun: boolean
  /** 写不进去的结果，已经可以发了。之后隔一会儿再写 */
  result?: StoredResult
  stopRetry(): void
  settled?(): Promise<void>
}

interface Active extends Pending {
  readonly command: Command
}

const failure = (code: ErrorCode, message: string, option?: OptionId): StoredResult => ({
  ok: false,
  error: { code, message, ...(option && { option }) },
})

const failureOf = (error: unknown): StoredResult =>
  error instanceof EdgeError
    ? failure(error.code, error.message, error.option)
    : // 原来的说明里什么都可能有
      failure('internal', 'the edge program has failed to do this')

/** 开始做了，做没做成不知道 */
export const UNKNOWN_RESULT = failure(
  'command_result_unknown',
  'the edge program cannot tell whether this was carried out',
)

/** 普通回执与重启对账共用。只在内部回执上携带符合 ToolIdentifier 的编号。 */
export function unknownPromptResult(nativeSessionId: string): StoredResult {
  return /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(nativeSessionId)
    ? { ...UNKNOWN_RESULT, promptBinding: nativeSessionId }
    : UNKNOWN_RESULT
}

export function createCommandHandler(deps: {
  uplink: Pick<Uplink, 'send' | 'gone' | 'drop' | 'reportInfo' | 'reportNewerOptions'>
  store: CommandStore
  sessions: SessionManager
  checkDir: SessionManagerDeps['checkDir']
  clock: Clock
  log: Logger
}): CommandHandler {
  const { uplink, store, sessions, checkDir, clock, log } = deps
  const inOrder = keyedQueue()
  const optionResults = keyedQueue()
  /** 写进本机的结果不在这里，在 `store` 里 */
  const active = new Map<string, Pending>()
  /** 中心说已经删除、本机还没清干净的会话。值是取消下一次重试的办法 */
  const leaving = new Map<string, () => void>()
  const watched = new Set<string>()
  /** 正在做的，`stop` 要等 */
  const busy = new Set<Promise<void>>()
  /** 这条连接上答过中心了。中心要先知道哪些还在做，才能正确理解别的结果 */
  let answered = false
  let stopped = false
  let stopping: Promise<void> | undefined

  function track(work: Promise<void>): void {
    const done: Promise<void> = work
      .catch((error: unknown) => log.error('a step has failed', { code: codeOf(error) }))
      .finally(() => busy.delete(done))
    busy.add(done)
  }

  /** 没见过的是 undefined。结果正在写的也算 'running'，写好了会发 */
  function stateOf(commandId: string): StoredResult | 'running' | undefined {
    const mine = active.get(commandId)
    if (mine) return mine.result ?? 'running'
    if (!isId(commandId)) return undefined
    const stored = store.get(commandId)
    if (stored?.state === 'done') return stored.result
    // 以前的程序留下的，做没做、做成没有都不知道
    return stored || store.damaged.includes(commandId) ? UNKNOWN_RESULT : undefined
  }

  /** 现在发不出去就算了：不管写没写成，下次对账都会带上 */
  function say(commandId: string, result: StoredResult, command?: Command): void {
    if (!answered) return
    uplink.send({ type: 'command_result', commandId, ...result })
    if (command?.kind === 'set_option' && result.result?.options) {
      uplink.reportNewerOptions(command.params.sessionId, result.result.options)
    }
  }

  // ---- 一条指令，从记下到有结果 ----

  /** 记下，然后开始做。返回之后才轮到同一个会话的下一条，不等它做完 */
  async function begin(mine: Active): Promise<void> {
    const { command } = mine
    const { commandId, kind } = command
    // 排队的时候断线了，或者停了
    if (active.get(commandId) !== mine) return
    mine.begun = true
    try {
      // 重启之后靠回合编号认出已经开始了的消息，所以别的指令不能带
      await store.begin(commandId, command.kind === 'prompt' ? command.params.turnId : undefined)
    } catch (error) {
      log.warn('command not noted', { commandId, kind, code: codeOf(error) })
      if (!ALWAYS.includes(kind)) return track(finish(mine, failureOf(error)))
    }
    track(carryOut(mine))
  }

  async function carryOut(mine: Active): Promise<void> {
    let result: StoredResult
    try {
      const value = await perform(mine)
      result = { ok: true, ...(value && { result: { ...value } }) }
    } catch (error) {
      result =
        error instanceof PromptDeliveryUnknown &&
        mine.command.kind === 'prompt' &&
        mine.command.params.trackTools
          ? unknownPromptResult(error.nativeSessionId)
          : failureOf(error)
    }
    // 会话管理按顺序改完，中心按收到的顺序更新整套选项。写盘也要排队，否则旧结果会盖掉
    // 新结果，甚至在重连时新结果已经报了 seen，旧的还在 running。取消和关闭不等它们。
    const { kind, params } = mine.command
    if (kind === 'set_option') return optionResults(params.sessionId, () => finish(mine, result))
    await finish(mine, result)
  }

  /** 一调用就要交给会话管理，次序才对：前面不能有 await */
  function perform(mine: Active): Promise<object | void> {
    const { command } = mine
    switch (command.kind) {
      case 'check_dir':
        return checkDir(command.params.path)
      case 'list_options':
        return listOptions(command.params)
      case 'prompt':
        if (!command.params.trackTools && command.params.nativeSessionId !== null)
          return sessions.prompt(command.params)
        // 首轮靠标记保留原生编号。新模式的每一轮还要凭它核对指令的送达阶段。
        return sessions.prompt(
          command.params,
          (clear) => {
            if (active.get(command.commandId) !== mine) return false
            mine.settled = clear
            return true
          },
          command.commandId,
        )
      case 'set_option':
        return sessions.setOption(command.params)
      case 'cancel':
        return sessions.cancel(command.params.sessionId, command.params.turnId)
      case 'answer_approval': {
        const { sessionId, approvalId, optionId } = command.params
        return sessions.answerApproval(sessionId, approvalId, optionId, command.commandId)
      }
      case 'close_session':
        return forget(command.params.sessionId)
    }
  }

  async function listOptions({ agent, cwd }: ListOptionsParams): Promise<ListOptionsResult> {
    const { resolvedPath } = await checkDir(cwd)
    return sessions.listOptions({ agent, cwd: resolvedPath })
  }

  async function finish(mine: Active, result: StoredResult): Promise<void> {
    const { commandId, kind } = mine.command
    log.info('command finished', { commandId, kind, code: result.error?.code })
    if (kind === 'set_option' && result.ok) store.noteOptionChange(commandId)
    await keep(mine, result)
    say(commandId, result, mine.command)
  }

  /** 写进本机。写不成就留在内存里，隔一会儿再写，直到写成或者中心确认了 */
  async function keep(mine: Pending, result: StoredResult): Promise<void> {
    const { commandId } = mine
    try {
      await store.finish(commandId, result)
    } catch (error) {
      // 写的时候中心确认了
      if (active.get(commandId) !== mine) return
      // 重试期间不反复记
      if (!mine.result) log.warn('result not stored', { commandId, code: codeOf(error) })
      mine.result = result
      if (!stopped) mine.stopRetry = clock.after(RETRY_MS, () => track(keep(mine, result)))
      return
    }
    if (active.get(commandId) !== mine) return
    active.delete(commandId)
    // 标记清不掉也要照常发结果，重启时还会检查它
    if (mine.settled) track(mine.settled())
  }

  // ---- 删除了的会话 ----

  async function forget(sessionId: string): Promise<void> {
    watched.delete(sessionId)
    uplink.gone(sessionId)
    await sessions.closeSession(sessionId)
    await uplink.drop(sessionId)
  }

  /** 清不掉就隔一会儿再试：这不是指令，没有人等着听结果 */
  async function leave(sessionId: string, again = false): Promise<void> {
    try {
      await forget(sessionId)
      leaving.delete(sessionId)
    } catch (error) {
      const code = codeOf(error)
      if (!again) log.warn('deleted session not cleared', { sessionId, code })
      if (code !== 'storage_error' || stopped) return void leaving.delete(sessionId)
      const retry = clock.after(RETRY_MS, () => track(leave(sessionId, true)))
      leaving.set(sessionId, retry)
    }
  }

  function dropWaiting(): void {
    for (const [commandId, { begun }] of active) if (!begun) active.delete(commandId)
  }

  return {
    retryResult(commandId, result, settled) {
      if (stopped) return
      const mine: Pending = {
        commandId,
        begun: true,
        result,
        ...(settled && { settled }),
        stopRetry: clock.after(RETRY_MS, () => track(keep(mine, result))),
      }
      active.set(commandId, mine)
    },

    received(command) {
      if (stopped) return
      const { commandId, kind, params } = command
      // 不能当文件名，就记不下来，也不留着：再来一次再答一次。编号里什么都可能有，不写进日志
      if (!isId(commandId)) {
        log.warn('command with an invalid id refused', { kind })
        return say(commandId, failure('invalid_request', 'the id of the command is invalid'))
      }
      const known = stateOf(commandId)
      if (known === 'running') return
      if (known) return say(commandId, known, command)
      const mine: Active = { commandId, command, begun: false, stopRetry() {} }
      active.set(commandId, mine)
      const start = () => begin(mine)
      track('sessionId' in params ? inOrder(params.sessionId, start) : start())
    },

    pending(ids) {
      if (stopped) return
      const asked = new Set(ids)
      const seen: SeenCommand[] = []
      const running: string[] = []
      const unseen: string[] = []
      for (const commandId of asked) {
        const state = stateOf(commandId)
        // 在这条连接上收到、还在排队的也算：不断线就一定会做
        if (state === 'running') running.push(commandId)
        else if (state) seen.push({ commandId, ...state })
        else unseen.push(commandId)
      }
      // 中心只问最早的一批。没问到的选项若比这批里的更早生效，必须一起排，
      // 否则在对账之后补发它，会用旧的权限等选项覆盖新的。
      const order = store.optionOrder
      const latest = seen.reduce((n, one) => Math.max(n, order.get(one.commandId) ?? 0), 0)
      const others: SeenCommand[] = []
      const include = (commandId: string, result: StoredResult) => {
        if (asked.has(commandId)) return
        const destination = (order.get(commandId) ?? Infinity) < latest ? seen : others
        destination.push({ commandId, ...result })
      }
      for (const { commandId, result } of store.unacked()) include(commandId, result)
      const changing = new Set<string>()
      for (const [commandId, { result, command }] of active) {
        if (result) include(commandId, result)
        else if (command?.kind === 'set_option') changing.add(command.params.sessionId)
      }
      const replies = toStates(orderOptions(seen, order), running, unseen)
      // 发送时就可能断线，不能在 offline 之后又把它改回 true
      answered = true
      for (const m of replies) uplink.send(m)
      if (!answered) return
      // 其余没问到的单独补发，拿到确认后本机才清得掉
      for (const { commandId, ...result } of orderOptions(others, order)) say(commandId, result)
      uplink.reportInfo(changing)
    },

    acked(commandId) {
      if (stopped || !isId(commandId)) return
      const mine = active.get(commandId)
      if (mine && !mine.result) return
      mine?.stopRetry()
      active.delete(commandId)
      if (mine?.settled) track(mine.settled())
      const cleared = store.ack(commandId, !!mine?.result).catch((error: unknown) => {
        // 还在，下次连上会再发一次
        log.warn('confirmed result not cleared', { commandId, code: codeOf(error) })
      })
      track(cleared)
    },

    gone(sessionId) {
      if (stopped || leaving.has(sessionId)) return
      leaving.set(sessionId, () => {})
      // 前面的指令先交给会话管理，才关得掉
      track(inOrder(sessionId, async () => (stopped ? undefined : track(leave(sessionId)))))
    },

    watch(sessionId, on) {
      if (stopped) return
      if (on) watched.add(sessionId)
      else watched.delete(sessionId)
      sessions.setWatching(sessionId, on)
    },

    rewatch(sessionId) {
      if (watched.has(sessionId)) sessions.setWatching(sessionId, true)
    },

    offline() {
      answered = false
      dropWaiting()
      for (const sessionId of watched) sessions.setWatching(sessionId, false)
      watched.clear()
    },

    stop() {
      stopping ??= (async () => {
        stopped = true
        dropWaiting()
        while (busy.size > 0) await Promise.all(busy)
        leaving.forEach((stopRetry) => stopRetry())
        // 没写进去的最后再试一次
        const unsaved = [...active.values()]
        unsaved.forEach((mine) => mine.stopRetry())
        await Promise.all(unsaved.map((mine) => keep(mine, mine.result!)))
        await Promise.all(busy)
      })()
      return stopping
    },
  }
}
