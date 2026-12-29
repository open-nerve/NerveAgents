// 上次的程序没做完的事：先给没有结果的指令一个结果，再给没有结尾的回合补上最后的话和结尾。
// 做完才连中心，所以这期间没有别的人碰这些会话
import type { ErrorCode } from '@nerveagents/protocol'
import type { Clock } from './clock.js'
import type { DriverEvent, DriverSession } from './driver/types.js'
import { codeOf, EdgeError } from './errors.js'
import { UNKNOWN_RESULT } from './link/commands.js'
import type { Logger } from './log.js'
import { Assembler, type Message } from './session/assembler.js'
import { clean } from './session/limits.js'
import { driverFor, unlessAborted, type SessionManagerDeps } from './session/session.js'
import type { RecordSink } from './session/turn.js'
import type { CommandStore, StoredResult } from './store/commands.js'
import { hashPrompt, type RunningTurn, type RunningTurns } from './store/running-turns.js'
import type { NewRecord } from './store/spool.js'

const AT_ONCE = 4
/** 全部回合加起来，这么久还没打开的就不打开了 */
const LIMIT_MS = 60_000
/** 会话在别处开着：每隔一会儿再试，最多这么久 */
const RETRY_MS = 1000
const IN_USE_MS = 15_000

type Deps = Pick<SessionManagerDeps, 'drivers' | 'checkDir'> & {
  runningTurns: RunningTurns
  spool: RecordSink
  commands: CommandStore
  clock: Clock
  log: Logger
  limitMs?: number
  /** 中止后不再打开，开着的关掉，没做完的留给下次启动。照样正常返回 */
  signal?: AbortSignal
}

interface Reason {
  code: ErrorCode
  message: string
}

export async function recover(deps: Deps): Promise<void> {
  const { runningTurns, clock, limitMs = LIMIT_MS, signal } = deps
  // 指令要对着标记看，所以在清掉任何标记之前
  await finishCommands(deps)
  const limit = new AbortController()
  const stopLimit = clock.after(limitMs, () =>
    limit.abort(new EdgeError('adapter_exited', 'the session could not be opened in time')),
  )
  const opening = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal
  const waiting = runningTurns.all()
  const work = async () => {
    for (let turn = waiting.shift(); turn; turn = waiting.shift()) {
      await recoverTurn(deps, turn, opening)
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work))
  stopLimit()
}

/** 不再执行。只有回合留下了标记的消息，才知道是交给了 agent 的 */
async function finishCommands({ commands, runningTurns, log }: Deps): Promise<void> {
  const turns = new Map(runningTurns.all().map((turn) => [turn.turnId, turn]))
  const results = new Map<string, StoredResult>(commands.damaged.map((id) => [id, UNKNOWN_RESULT]))
  for (const { commandId, turnId = '' } of commands.interrupted()) {
    const nativeSessionId = turns.get(turnId)?.nativeSessionId
    results.set(
      commandId,
      nativeSessionId ? { ok: true, result: { nativeSessionId } } : UNKNOWN_RESULT,
    )
  }
  for (const [commandId, result] of results) {
    try {
      await commands.finish(commandId, result)
    } catch (error) {
      // 中心来问时一样答不知道
      log.warn('result not stored', { commandId, code: codeOf(error) })
    }
  }
}

async function recoverTurn(deps: Deps, turn: RunningTurn, opening: AbortSignal): Promise<void> {
  const { runningTurns, log, signal } = deps
  const { sessionId, turnId } = turn
  const at = { sessionId, turnId }
  try {
    const { messages, missing } = await lastWords(deps, turn, opening)
    if (signal?.aborted) return
    const code = await write(deps, turn, messages, missing)
    await runningTurns.clear(sessionId)
    log.info('turn recovered', { ...at, messages: messages.length, code })
  } catch (error) {
    // 标记还在，下次启动再做。已经写下的会再写一遍，中心去掉重复的
    log.warn('turn not recovered', { ...at, code: codeOf(error) })
  }
}

/** 还没有记下的那几条消息。会话打不开就说为什么 */
async function lastWords(
  deps: Deps,
  turn: RunningTurn,
  opening: AbortSignal,
): Promise<{ messages: Message[]; missing?: Reason }> {
  try {
    const session = await openSession(deps, turn, opening)
    // 打开时重放已经到齐。先关：进程没了才算完，事件也要关了才有尽头
    await session.close()
    const events: DriverEvent[] = []
    for await (const event of session.events) events.push(event)
    return { messages: missingMessages(events, turn) }
  } catch (error) {
    const { code, message } =
      error instanceof EdgeError
        ? error
        : // 原来的说明里什么都可能有
          new EdgeError('internal', 'the session could not be read')
    return { messages: [], missing: { code, message } }
  }
}

async function openSession(
  { drivers, checkDir, clock }: Deps,
  { agent, cwd, nativeSessionId }: RunningTurn,
  signal: AbortSignal,
): Promise<DriverSession> {
  signal.throwIfAborted()
  const { resolvedPath } = await unlessAborted(checkDir(cwd), signal)
  const driver = driverFor({ drivers }, agent)
  const input = { cwd: resolvedPath, nativeSessionId, replayHistory: true, signal }
  const start = clock.monotonic()
  for (;;) {
    try {
      return await driver.open(input)
    } catch (error) {
      const again = codeOf(error) === 'session_in_use' && clock.monotonic() - start < IN_USE_MS
      if (!again || !(await pause(clock, signal))) throw error
    }
  }
}

/** 等到下一次再试。中止了返回 false */
async function pause(clock: Clock, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  let cancel = () => {}
  const passed = new Promise<void>((resolve) => (cancel = clock.after(RETRY_MS, resolve)))
  await unlessAborted(passed, signal).catch(() => {})
  cancel()
  return !signal.aborted
}

/** 这个回合在重放里的消息，和当时直接记下来的一模一样；去掉标记里已经有的 */
function missingMessages(events: DriverEvent[], { promptHash, nativeIds }: RunningTurn): Message[] {
  // 同样的话可能说过几次，没有结尾的是最后一次
  const start = events.findLastIndex(
    (event) => event.type === 'turn_started' && hashPrompt(event.text) === promptHash,
  )
  if (start < 0) return []
  const texts = new Assembler()
  const messages: Message[] = []
  for (const event of events.slice(start + 1)) {
    // 之后的是用户在终端里说的
    if (event.type === 'turn_started') break
    if (event.type === 'message_delta') texts.add(event.messageId, event.text)
    if (event.type !== 'message_done') continue
    const message = texts.finish(event.messageId)
    if (message && !nativeIds.includes(message.messageId)) messages.push(message)
  }
  return messages
}

/** 都写成了才返回，返回的是提示里的原因。磁盘出错就抛出 */
async function write(
  { spool, clock, log }: Deps,
  { sessionId, turnId, lastSeq, pendingApprovals }: RunningTurn,
  messages: Message[],
  missing: Reason | undefined,
): Promise<ErrorCode | undefined> {
  type Content = Pick<NewRecord, 'kind' | 'body'> & { nativeId?: string }
  const append = async (content: Content) => {
    const record = { turnId, at: new Date(clock.now()).toISOString(), ...content } as NewRecord
    try {
      await spool.append(sessionId, record, lastSeq)
    } catch (error) {
      const code = codeOf(error)
      // 不合协议的只跳过它自己。没有结尾就不算做完
      if (code !== 'internal' || record.kind === 'turn_end') throw error
      log.warn('record not stored', { sessionId, turnId, kind: record.kind, code })
    }
  }

  let reason = missing
  try {
    for (const { messageId, ...body } of messages) {
      await append({ kind: 'agent_message', nativeId: messageId, body })
    }
  } catch (error) {
    if (!(error instanceof EdgeError) || error.code !== 'spool_full') throw error
    reason = error
  }
  for (const approvalId of pendingApprovals) {
    await append({ kind: 'approval_resolved', body: { approvalId, outcome: 'expired' } })
  }
  if (reason) {
    const message = `the last messages of this turn may be missing: ${clean(reason.message)}`
    await append({ kind: 'notice', body: { code: reason.code, message } })
  }
  await append({ kind: 'turn_end', body: { reason: 'interrupted' } })
  return reason?.code
}
