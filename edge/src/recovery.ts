// 上次的程序没做完的事：先给没有结果的指令一个结果，再给没有结尾的回合补上最后的话和结尾。
// 做完才连中心，所以这期间没有别的人碰这些会话
import type { DurableRecord, ErrorCode } from '@nerveagents/protocol'
import type { Clock } from './clock.js'
import type { DriverEvent, DriverSession } from './driver/types.js'
import { codeOf, EdgeError } from './errors.js'
import { UNKNOWN_RESULT, type CommandHandler } from './link/commands.js'
import type { Logger } from './log.js'
import { missingMessages } from './missing-messages.js'
import type { Message } from './session/assembler.js'
import { clean } from './session/limits.js'
import { driverFor, unlessAborted, type SessionManagerDeps } from './session/session.js'
import type { CommandStore, StoredResult } from './store/commands.js'
import type { RunningTurn, RunningTurns } from './store/running-turns.js'
import type { NewRecord, Spool } from './store/spool.js'

const AT_ONCE = 4
/** 全部回合加起来，这么久还没打开的就不打开了 */
const LIMIT_MS = 60_000
/** 会话在别处开着：每隔一会儿再试，最多这么久 */
const RETRY_MS = 1000
const IN_USE_MS = 15_000

type Deps = Pick<SessionManagerDeps, 'drivers' | 'checkDir'> & {
  runningTurns: RunningTurns
  spool: Pick<Spool, 'append' | 'pending' | 'lastEndedTurn'> & Partial<Pick<Spool, 'progress'>>
  commands: CommandStore
  retryResult?: CommandHandler['retryResult']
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

interface Unsaved {
  commandId: string
  result: StoredResult
  clearMark?(): Promise<void>
}

export async function recover(deps: Deps): Promise<void> {
  const { runningTurns, clock, limitMs = LIMIT_MS, signal } = deps
  // 指令要对着标记看，所以在清掉任何标记之前
  const unsaved = await finishCommands(deps)
  const limit = new AbortController()
  const stopLimit = clock.after(limitMs, () =>
    limit.abort(new EdgeError('adapter_exited', 'the session could not be opened in time')),
  )
  const opening = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal
  const waiting = runningTurns.all()
  const work = async () => {
    for (let turn = waiting.shift(); turn; turn = waiting.shift()) {
      await recoverTurn(deps, turn, opening, unsaved.get(turn.turnId))
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work))
  stopLimit()
  for (const { commandId, result, clearMark } of unsaved.values()) {
    deps.retryResult?.(commandId, result, clearMark)
  }
}

// 首版先落标记再派活。只有后续的消息、审批能证明已经进入执行，提示或结束本身不能。
function hasEvidence(turn: RunningTurn, spool: Deps['spool']) {
  return (
    !turn.legacy ||
    turn.nativeIds.length > 0 ||
    turn.pendingApprovals.length > 0 ||
    spool
      .pending(turn.sessionId, turn.lastSeq)
      .some(
        (r) =>
          r.turnId === turn.turnId &&
          (r.kind === 'agent_message' || r.kind === 'approval_requested'),
      )
  )
}

async function finishCommands({ commands, runningTurns, log, retryResult, spool }: Deps) {
  const turns = new Map(runningTurns.all().map((turn) => [turn.turnId, turn]))
  const unsaved = new Map<string, Unsaved>()
  const damaged = commands.damaged.map((commandId) => ({ commandId, turnId: undefined }))
  for (const { commandId, turnId } of [...damaged, ...commands.interrupted()]) {
    const turn = turnId && turns.get(turnId)
    const nativeSessionId = turn && hasEvidence(turn, spool) && turn.nativeSessionId
    const result = nativeSessionId ? { ok: true, result: { nativeSessionId } } : UNKNOWN_RESULT
    try {
      await commands.finish(commandId, result)
    } catch (error) {
      log.warn('result not stored', { commandId, code: codeOf(error) })
      // 原生编号只有标记里有。回合补完之后才能把清标记的事交给重试
      if (turnId && turn) unsaved.set(turnId, { commandId, result })
      else retryResult?.(commandId, result)
    }
  }
  return unsaved
}

async function recoverTurn(
  deps: Deps,
  turn: RunningTurn,
  opening: AbortSignal,
  unsaved?: Unsaved,
): Promise<void> {
  const { runningTurns, log, signal } = deps
  const { sessionId, turnId } = turn
  const at = { sessionId, turnId }
  try {
    // 结尾可能已经写好，只是没来得及清标记，或仍在等首条消息的结果写好。
    if (deps.spool.lastEndedTurn(sessionId) !== turnId) {
      const { messages, missing } = hasEvidence(turn, deps.spool)
        ? await lastWords(deps, turn, opening)
        : {
            messages: [],
            missing: {
              code: 'command_result_unknown' as const,
              message: 'the previous program did not record delivery',
            },
          }
      if (signal?.aborted) return
      const pending = deps.spool.pending(sessionId, turn.lastSeq).filter((r) => r.turnId === turnId)
      const code = await write(deps, turn, pending, messages, missing)
      log.info('turn recovered', { ...at, messages: messages.length, code })
    }
    if (unsaved) unsaved.clearMark = () => runningTurns.clear(sessionId, turnId)
    else await runningTurns.clear(sessionId, turnId)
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
    const { messages, differing } = missingMessages(events, turn)
    if (differing > 0) {
      const { sessionId, turnId } = turn
      deps.log.warn('replayed text differs', { sessionId, turnId, messages: differing })
    }
    return { messages }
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

/** 都写成了才返回，返回的是提示里的原因。磁盘出错就抛出 */
async function write(
  { spool, clock, log }: Deps,
  { sessionId, turnId, lastSeq, pendingApprovals }: RunningTurn,
  stored: DurableRecord[],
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
    // 最后一个记下的编号、上次恢复到一半补的话，都可能已经写进暂存。再写会挤掉后面的
    const pending = new Map<string, string>()
    if (messages.length > 0) {
      for (const record of stored) {
        if (record.kind === 'agent_message') {
          pending.set(record.nativeId, record.body.text)
        }
      }
    }
    for (const { messageId, ...body } of messages) {
      if (pending.get(messageId) === body.text) continue
      await append({ kind: 'agent_message', nativeId: messageId, body })
    }
  } catch (error) {
    if (!(error instanceof EdgeError) || error.code !== 'spool_full') throw error
    reason = error
  }
  const resolved = new Set(
    stored.flatMap((r) => (r.kind === 'approval_resolved' ? [r.body.approvalId] : [])),
  )
  // 结论上行后已确认清队，但从旧标记移除审批的那次写入可能还没完成。
  for (const event of spool.progress?.(sessionId, turnId) ?? []) {
    if (event.kind === 'approval_resolved') resolved.add(event.approvalId)
  }
  for (const approvalId of pendingApprovals) {
    if (resolved.has(approvalId)) continue
    await append({ kind: 'approval_resolved', body: { approvalId, outcome: 'expired' } })
  }
  if (reason) {
    const message = `the last messages of this turn may be missing: ${clean(reason.message)}`
    const { code } = reason
    if (
      !stored.some((r) => r.kind === 'notice' && r.body.code === code && r.body.message === message)
    ) {
      await append({ kind: 'notice', body: { code, message } })
    }
  }
  await append({ kind: 'turn_end', body: { reason: 'interrupted' } })
  return reason?.code
}
