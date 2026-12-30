// 上次的程序没做完的事：先给没有结果的指令一个结果，再给没有结尾的回合补上最后的话和结尾。
// 启动先恢复，写盘失败的会话单独等待空间恢复，期间不能接新任务。
import { randomUUID } from 'node:crypto'
import type { DurableRecord, ErrorCode } from '@nerveagents/protocol'
import type { Clock } from './clock.js'
import type { DriverEvent, DriverSession } from './driver/types.js'
import { codeOf, EdgeError } from './errors.js'
import { UNKNOWN_RESULT, unknownPromptResult, type CommandHandler } from './link/commands.js'
import type { Logger } from './log.js'
import { missingMessages } from './missing-messages.js'
import type { Message } from './session/assembler.js'
import { clean } from './session/limits.js'
import {
  driverFor,
  unlessAborted,
  type DeferClear,
  type SessionManagerDeps,
} from './session/session.js'
import { trackedReplay } from './tracked-replay.js'
import type { Progress } from './store/tool-journal.js'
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
  spool: Pick<Spool, 'append' | 'pending' | 'lastEndedTurn'> &
    Partial<Pick<Spool, 'progress' | 'retry'>>
  commands: CommandStore
  retryResult?: CommandHandler['retryResult']
  clock: Clock
  log: Logger
  limitMs?: number
  defer?(turn: RunningTurn, delivered: boolean): void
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
  turn?: RunningTurn
}

function delivered(turn: RunningTurn, commands: CommandStore) {
  const { tracking } = turn
  if (!tracking || tracking.delivery === 'prepared') return false
  if (tracking.delivery === 'delivered') return true
  const saved = commands.get(tracking.commandId)
  return (
    saved?.state === 'done' &&
    saved.result.ok &&
    commands.turnOf(tracking.commandId) === turn.turnId &&
    saved.result.result?.nativeSessionId === turn.nativeSessionId
  )
}

export async function recover(deps: Deps): Promise<void> {
  const { runningTurns, clock, limitMs = LIMIT_MS, signal } = deps
  // 指令要对着标记看，所以在清掉任何标记之前
  const waiting = runningTurns.all()
  const unsaved = await finishCommands(deps, waiting)
  const held = new Set(unsaved.map((item) => item.turn?.turnId))
  const ended = new Set<string>()
  const limit = new AbortController()
  const stopLimit = clock.after(limitMs, () =>
    limit.abort(new EdgeError('adapter_exited', 'the session could not be opened in time')),
  )
  const opening = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal
  const work = async () => {
    for (let turn = waiting.shift(); turn; turn = waiting.shift()) {
      const pending = held.has(turn.turnId)
      const done = await recoverTurn(deps, turn, opening, pending)
      if (done && pending) ended.add(turn.turnId)
      if (!done && !pending && !signal?.aborted) deps.defer?.(turn, delivered(turn, deps.commands))
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work))
  stopLimit()
  // 可能不只派活指令，还有已经答复、结果尚未落盘的审批指令。
  const pending = new Set(unsaved)
  for (const item of unsaved) {
    const { commandId, result, turn } = item
    deps.retryResult?.(
      commandId,
      result,
      turn
        ? async () => {
            pending.delete(item)
            if ([...pending].some((other) => other.turn === turn)) return
            if (signal?.aborted) return
            // 只有指令结果还在等待时，收到确认就立即释放原标记。
            // 结尾或清标记仍写不进去，才让这个会话继续等空间恢复。
            if (ended.has(turn.turnId)) {
              try {
                await runningTurns.clear(turn.sessionId, turn.turnId)
                return
              } catch (error) {
                deps.log.warn('turn mark not cleared', {
                  sessionId: turn.sessionId,
                  code: codeOf(error),
                })
              }
            }
            deps.defer?.(turn, delivered(turn, deps.commands))
          }
        : undefined,
    )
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

function commandResult(deps: Deps, turn: RunningTurn, commandId: string): StoredResult {
  const { tracking, nativeSessionId } = turn
  if (tracking) {
    if (tracking.commandId !== commandId) return UNKNOWN_RESULT
    if (tracking.delivery === 'prepared')
      return {
        ok: false,
        error: { code: 'command_undelivered', message: 'the prompt was not sent' },
      }
    if (tracking.delivery === 'attempting') return unknownPromptResult(nativeSessionId)
  } else if (!hasEvidence(turn, deps.spool)) return UNKNOWN_RESULT
  return { ok: true, result: { nativeSessionId } }
}

async function finishCommands(deps: Deps, waiting: RunningTurn[]) {
  const { commands, log, spool } = deps
  const turns = new Map(waiting.map((turn) => [turn.turnId, turn]))
  const answers = new Map<string, RunningTurn>()
  for (const turn of waiting) {
    if (!turn.tracking) continue
    try {
      // 先重做中断的追加和确认。排空队列不能抹掉已答的证据。
      await spool.retry?.(turn.sessionId)
    } catch (error) {
      // 尚未排空不能否定此前已同步的答复。恢复本回合时会再次等候整个事务。
      log.warn('turn storage not ready', { sessionId: turn.sessionId, code: codeOf(error) })
    }
    try {
      for (const item of spool.progress?.(turn.sessionId, turn.turnId) ?? []) {
        if (item.kind === 'approval_resolved' && item.outcome === 'answered')
          answers.set(item.eventId, turn)
      }
    } catch (error) {
      log.warn('turn progress unavailable', { sessionId: turn.sessionId, code: codeOf(error) })
    }
  }
  const unsaved: Unsaved[] = []
  const damaged = commands.damaged.map((commandId) => ({ commandId, turnId: undefined }))
  for (const { commandId, turnId } of [...damaged, ...commands.interrupted()]) {
    const turn = turnId ? turns.get(turnId) : answers.get(commandId)
    const result = turn
      ? turnId
        ? commandResult(deps, turn, commandId)
        : { ok: true }
      : UNKNOWN_RESULT
    try {
      await commands.finish(commandId, result)
    } catch (error) {
      log.warn('result not stored', { commandId, code: codeOf(error) })
      unsaved.push({ commandId, result, ...(turn && { turn }) })
    }
  }
  return unsaved
}

async function recoverTurn(
  deps: Deps,
  turn: RunningTurn,
  opening: AbortSignal,
  pending: boolean,
  received = delivered(turn, deps.commands),
): Promise<boolean> {
  const { runningTurns, log, signal } = deps
  const { sessionId, turnId } = turn
  const at = { sessionId, turnId }
  try {
    if (signal?.aborted) return false
    if (turn.tracking) await deps.spool.retry?.(sessionId)
    // 结尾可能已经写好，只是没来得及清标记，或仍在等首条消息的结果写好。
    if (deps.spool.lastEndedTurn(sessionId) !== turnId) {
      if (turn.tracking) await finishTracked(deps, turn, opening, received)
      else {
        const { messages, missing } = hasEvidence(turn, deps.spool)
          ? await lastWords(deps, turn, opening)
          : {
              messages: [],
              missing: {
                code: 'command_result_unknown' as const,
                message: 'the previous program did not record delivery',
              },
            }
        if (signal?.aborted) return false
        const pending = deps.spool
          .pending(sessionId, turn.lastSeq)
          .filter((r) => r.turnId === turnId)
        const code = await write(deps, turn, pending, messages, missing)
        log.info('turn recovered', { ...at, messages: messages.length, code })
      }
    }
    if (!pending && !signal?.aborted) await runningTurns.clear(sessionId, turnId)
    return true
  } catch (error) {
    // 标记还在。该会话等待恢复，其他会话仍能接活。
    if (!signal?.aborted) log.warn('turn not recovered', { ...at, code: codeOf(error) })
    return false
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
  { agent, cwd, nativeSessionId, tracking }: RunningTurn,
  signal: AbortSignal,
): Promise<DriverSession> {
  signal.throwIfAborted()
  const { resolvedPath } = await unlessAborted(checkDir(cwd), signal)
  if (tracking && resolvedPath !== cwd)
    throw new EdgeError('storage_error', 'the original directory has changed')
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

/** 只在存在可核实的消息或调用时打开重放，不允许借当前目录替代原工作目录。 */
async function history(deps: Deps, turn: RunningTurn, opening: AbortSignal, progress: Progress[]) {
  if (!progress.some((item) => item.kind === 'agent_message' || item.kind === 'tool_call'))
    return []
  try {
    const session = await openSession(deps, turn, opening)
    await session.close()
    if (session.nativeSessionId !== turn.nativeSessionId) return []
    const events: DriverEvent[] = []
    for await (const event of session.events) {
      if (event.type === 'error') return []
      events.push(event)
    }
    return events
  } catch (error) {
    deps.log.warn('turn replay unavailable', { sessionId: turn.sessionId, code: codeOf(error) })
    return []
  }
}

type Content<T> = T extends unknown ? Omit<T, 'eventId' | 'at' | 'turnId'> : never

async function finishTracked(
  deps: Deps,
  turn: RunningTurn,
  opening: AbortSignal,
  received: boolean,
) {
  const { spool, clock, signal } = deps
  const { sessionId, turnId, lastSeq } = turn
  if (!spool.progress) throw new EdgeError('storage_error', 'missing recovery progress')
  if (received && turn.tracking?.delivery === 'attempting') {
    // 本次原指令的成功结果确认已交付。先推进标记，防止命令清队后丢失唯一证据。
    await deps.runningTurns.advance(sessionId, turnId, 'delivered')
  }
  const progress = spool.progress(sessionId, turnId)
  if (progress.some((item) => item.kind === 'turn_end')) return
  const append = async (content: Content<NewRecord>) => {
    signal?.throwIfAborted()
    const record = {
      turnId,
      eventId: randomUUID(),
      at: new Date(clock.now()).toISOString(),
      ...content,
    }
    await spool.append(sessionId, record, lastSeq)
  }
  if (received) {
    const tracking = progress.filter((item) => item.kind === 'tool_tracking')
    if (!tracking.some((item) => item.body.mode === 'enabled'))
      await append({ kind: 'tool_tracking', body: { mode: 'enabled' } })
    const gap = tracking.some((item) => item.body.mode === 'incomplete')
    const approvals = new Set<string>()
    const resolved = new Set<string>()
    for (const item of progress) {
      if (item.kind === 'approval_requested') approvals.add(item.approvalId)
      if (item.kind === 'approval_resolved') resolved.add(item.approvalId)
    }
    const replay = gap ? [] : await history(deps, turn, opening, progress)
    const { records, incomplete } = trackedReplay(replay, progress, turn)
    let missing = incomplete || turn.pendingApprovals.some((id) => !approvals.has(id))
    for (const record of records) {
      try {
        await append(record)
      } catch (error) {
        if (!['spool_full', 'internal'].includes(codeOf(error))) throw error
        // 恢复进度已满不能指望清队可用。保留可信前缀，给审批失效、缺口和结尾留余量。
        missing = true
        break
      }
    }
    for (const approvalId of approvals) {
      if (!resolved.has(approvalId))
        await append({ kind: 'approval_resolved', body: { approvalId, outcome: 'expired' } })
    }
    if (missing && !gap) await append({ kind: 'tool_tracking', body: { mode: 'incomplete' } })
  }
  await append({ kind: 'turn_end', body: { reason: 'interrupted' } })
}

type Job = {
  stop: AbortController
  cancel?: () => void
  work?: Promise<void>
}
const RETRY_STORAGE_MS = 5000
/** 启动阶段失败的会话、运行中回执未写成的会话，各自等空间恢复。
 * 原适配器退出后才允许打开重放。删除会话先撤掉定时器，再等已经开始的写入。 */
export function createRecovery(deps: Deps) {
  const { clock, runningTurns, commands, signal } = deps
  const jobs = new Map<string, Job>()
  let stopped = false
  let active = 0
  function schedule(
    sessionId: string,
    turnId: string,
    received: boolean,
    closed?: Promise<void>,
    defer?: DeferClear,
  ) {
    if (stopped || signal?.aborted || jobs.has(sessionId)) return
    const job: Job = { stop: new AbortController() }
    jobs.set(sessionId, job)
    // 派活结果写成或已经收到中心确认，二者均可释放。中心确认后本机指令文件的删除可能失败。
    let waiting = false
    if (defer)
      waiting = defer(async () => {
        waiting = false
      })
    const halt = signal ? AbortSignal.any([signal, job.stop.signal]) : job.stop.signal
    const tick = () => {
      if (halt.aborted) return
      job.cancel = clock.after(RETRY_STORAGE_MS, () => {
        if (halt.aborted) return
        if (active >= AT_ONCE) return tick()
        active++
        job.work = attempt().then((done) => {
          active--
          if (done || halt.aborted) {
            if (jobs.get(sessionId) === job) jobs.delete(sessionId)
          } else tick()
        })
      })
    }
    async function attempt() {
      const turn = runningTurns.all().find((t) => t.sessionId === sessionId && t.turnId === turnId)
      if (!turn) return true
      if (waiting) return false
      if (
        closed &&
        !defer &&
        turn.tracking &&
        commands.get(turn.tracking.commandId)?.state === 'running'
      )
        return false
      const limit = new AbortController()
      const cancel = clock.after(deps.limitMs ?? LIMIT_MS, () =>
        limit.abort(new EdgeError('adapter_exited', 'the session could not be opened in time')),
      )
      try {
        return await recoverTurn(
          { ...deps, signal: halt },
          turn,
          AbortSignal.any([halt, limit.signal]),
          false,
          received,
        )
      } finally {
        cancel()
      }
    }
    if (closed) void closed.then(tick)
    else tick()
  }
  async function drop(id: string) {
    const job = jobs.get(id)
    if (!job) return
    job.stop.abort()
    job.cancel?.()
    await job.work
    if (jobs.get(id) === job) jobs.delete(id)
  }
  return {
    start: () =>
      recover({
        ...deps,
        defer: ({ sessionId, turnId }, received) => schedule(sessionId, turnId, received),
      }),
    busy: (sessionId: string) => jobs.has(sessionId),
    schedule,
    drop,
    async stop() {
      stopped = true
      await Promise.all([...jobs.keys()].map(drop))
    },
  }
}
