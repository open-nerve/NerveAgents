import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  AgentKind,
  ToolDetailCancel,
  ToolDetailRead,
  ToolDetailResult,
  ToolReaderCapability,
} from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import type { Clock } from '../clock.js'
import type { AgentDriver, ReadTarget } from '../driver/types.js'
import type { RunningTurns } from '../store/running-turns.js'
import type { NewRecord } from '../store/spool.js'
import { invalidates, running } from '../store/tool-evidence.js'
import { detailFrame, identity } from './detail-frame.js'
import type { Uplink } from './uplink.js'

const LIMIT = 2
const MAX_MS = 8000
type Reason = NonNullable<ToolDetailResult['reason']>
type Driver = Pick<AgentDriver, 'checkToolDetail' | 'readToolDetail'>
type Deps = {
  machineId: string
  drivers: Partial<Record<AgentKind, Driver>>
  readers(): readonly ToolReaderCapability[] | undefined
  checkDir(
    cwd: string,
    options: { signal: AbortSignal; limitMs: number },
  ): Promise<{ resolvedPath: string }>
  runningTurns: Pick<RunningTurns, 'binding'>
  clock: Clock
  uplink: Pick<Uplink, 'detail' | 'canRead' | 'toolEvidence'>
}
type Task = {
  q: ToolDetailRead
  source: symbol
  controller: AbortController
  until: number
  disarm(): void
}
type Target = ReadTarget & { reader: ToolReaderCapability }
function failed(q: ToolDetailRead, reason: Reason): ToolDetailResult {
  return { type: 'tool_detail_result', ...identity(q), ok: false, reason }
}

// 项目编号和历史会话的归属由中心按原行核对。本机以允许范围内的规范路径、
// 执行标记和原生线程元数据核对工作目录，不能从当前会话推回旧回合。
function target(deps: Deps, q: ToolDetailRead): Target | Reason {
  const { ref, sessionId, turnId, callKey, cwd } = q
  if (
    q.machineId !== deps.machineId ||
    !q.projectId ||
    !isAbsolute(cwd) ||
    q.bindingVersion !== ref.bindingVersion
  )
    return 'stale'
  if (
    !ref.threadId ||
    !ref.itemId ||
    !ref.itemType ||
    (ref.state !== 'confirmed' && ref.state !== 'pending')
  )
    return 'ambiguous'
  const driver = deps.drivers[ref.driver]
  if (!driver?.readToolDetail || !driver.checkToolDetail) return 'unsupported'
  const local = deps.uplink.toolEvidence(q)
  const summary = local.latest?.summary
  if (q.phase === 'runtime' && ref.state === 'pending' && summary && !running(summary.status))
    return 'finished'
  if (local.blocked) return 'stale'
  const mark = deps.runningTurns.binding(sessionId, turnId)
  if (
    mark &&
    (mark.agent !== ref.driver ||
      mark.nativeSessionId !== ref.threadId ||
      mark.cwd !== cwd ||
      mark.tracking?.delivery !== 'delivered')
  )
    return 'stale'
  if ((local.tracking || mark) && !summary) return 'stale'
  let phase = q.phase
  if (summary && running(summary.status)) {
    if (phase === 'history' || local.ended) return 'stale'
  } else if (phase === 'runtime') {
    if (!summary || ref.state !== 'confirmed' || !ref.nativeTurnId) return 'finished'
    phase = 'history'
  }
  if (phase === 'runtime' && (!mark?.tracking || !local.tracking)) return 'finished'
  if (
    phase === 'history' &&
    (ref.state !== 'confirmed' || !ref.nativeTurnId || (local.tracking && !local.scope))
  )
    return 'ambiguous'
  const cap = deps
    .readers()
    ?.find((c) => c.driver === ref.driver && c.format === ref.format && c.itemType === ref.itemType)
  if (!cap || cap[phase] === 'unknown' || summary?.[phase] === 'unknown') return 'unavailable'
  if (cap[phase] === 'unsupported' || summary?.[phase] === 'unsupported') return 'unsupported'
  const state: Target = {
    callKey,
    cwd,
    phase,
    reader: { ...cap },
    ...(phase === 'runtime' && { executionId: mark!.tracking!.executionId }),
  }
  return driver.checkToolDetail(ref, state) ?? state
}

export function createToolDetails(deps: Deps) {
  const { clock, uplink } = deps
  const tasks = new Map<string, Task>()
  const working = new Set<Promise<void>>()
  const recent = new Set<string>()
  let stopped = false
  const left = (task: Task) => Math.floor(task.until - clock.monotonic())

  function done(task: Task) {
    if (tasks.get(task.q.requestId) !== task) return
    tasks.delete(task.q.requestId)
    task.disarm()
    task.controller.abort()
  }

  function reject(q: ToolDetailRead, source: symbol, reason: Reason) {
    const result = failed(q, reason)
    uplink.detail(source, q.sessionId, new AbortController().signal, () => result)
  }

  function timeout(task: Task) {
    done(task)
    reject(task.q, task.source, 'timeout')
  }

  function verify(task: Task, original: Target): Reason | undefined {
    if (task.controller.signal.aborted || !uplink.canRead(task.source, task.q.sessionId))
      return 'cancelled'
    if (left(task) <= 0) return 'timeout'
    const current = target(deps, task.q)
    if (typeof current === 'string') return current
    if (current.phase !== original.phase) return 'finished'
    if (!isDeepStrictEqual(current, original)) return 'stale'
  }

  function queue(task: Task, result: ToolDetailResult, original?: Target) {
    const { q, source, controller } = task
    if (controller.signal.aborted) return
    if (left(task) <= 0) return timeout(task)
    const queued = uplink.detail(source, q.sessionId, controller.signal, () => {
      try {
        const reason = original ? verify(task, original) : undefined
        if (left(task) <= 0) return failed(q, 'timeout')
        return reason ? failed(q, reason) : result
      } catch {
        return failed(q, 'unavailable')
      } finally {
        done(task)
      }
    })
    if (!queued) done(task)
  }

  async function run(task: Task) {
    const { q, controller } = task
    const { signal } = controller
    try {
      const original = target(deps, q)
      if (typeof original === 'string') return queue(task, failed(q, original))
      let denied: Reason | undefined
      const check = async (until: AbortSignal) => {
        until.throwIfAborted()
        const limitMs = left(task)
        if (limitMs <= 0) return false
        const { resolvedPath } = await deps.checkDir(q.cwd, { signal: until, limitMs })
        denied ??= resolvedPath === q.cwd ? verify(task, original) : 'stale'
        return !denied && !until.aborted
      }
      if (!(await check(signal))) return queue(task, failed(q, denied ?? 'unavailable'))
      // 驱动在读取前后自行复核。调度层另行核实目录，不能依赖各驱动
      // 调用授权回调的时机或次数。
      const authorized = async (until: AbortSignal) => {
        denied ??= verify(task, original)
        return !denied && !until.aborted
      }
      const driver = deps.drivers[q.ref.driver]!
      const result = await driver.readToolDetail!(
        q.ref,
        { ...original, authorized },
        clock.now() + left(task),
        signal,
      )
      if (signal.aborted) return
      if (result.ok && !(await check(signal)))
        return queue(task, failed(q, denied ?? 'unavailable'))
      if (denied) return queue(task, failed(q, denied))
      const frame =
        result.ok && result.detail?.source === original.phase
          ? detailFrame(q, result.detail)
          : failed(q, result.reason ?? 'unavailable')
      // 驱动的异常返回也只能终止这次查看，不让不合约的响应上网。
      const checked = parseEdgeToCenter(JSON.stringify(frame))
      if (checked.type !== 'tool_detail_result') return queue(task, failed(q, 'unavailable'))
      // 排队保留的只是一帧的副本，避免裁剪后的字符串切片牵住整个原始输出。
      queue(task, checked, checked.ok ? original : undefined)
    } catch {
      queue(task, failed(q, 'unavailable'))
    }
  }

  function receive(q: ToolDetailRead | ToolDetailCancel, source: symbol) {
    if (stopped || !uplink.canRead(source, q.sessionId)) return
    const task = tasks.get(q.requestId)
    if (q.type === 'tool_detail_cancel') {
      if (task && task.source === source && isDeepStrictEqual(identity(q), identity(task.q)))
        done(task)
      return
    }
    if (task || recent.has(q.requestId)) return
    recent.add(q.requestId)
    if (recent.size > 64) recent.delete(recent.values().next().value!)
    // 被取消的子进程真正退出前仍占名额，排队待发的正文也至多两份。
    if (tasks.size >= LIMIT || working.size >= LIMIT) return reject(q, source, 'busy')
    const ms = Math.min(MAX_MS, q.remainingMs)
    if (!(ms > 0)) return reject(q, source, 'timeout')
    const current: Task = {
      q,
      source,
      controller: new AbortController(),
      until: clock.monotonic() + ms,
      disarm: clock.after(ms, () => timeout(current)),
    }
    tasks.set(q.requestId, current)
    const work = run(current).finally(() => working.delete(work))
    working.add(work)
  }

  function invalidate(id?: string, record?: NewRecord) {
    if (!id) recent.clear()
    for (const task of tasks.values()) {
      const { q } = task
      if (id !== undefined && q.sessionId !== id) continue
      if (record && !invalidates(q, record)) continue
      done(task)
      if (record) {
        const ended =
          record.kind === 'turn_end' ||
          (record.kind === 'tool_update' &&
            record.body.callKey === q.callKey &&
            !running(record.body.summary.status))
        reject(q, task.source, ended && q.phase === 'runtime' ? 'finished' : 'stale')
      }
    }
  }

  return {
    receive,
    invalidate,
    async stop() {
      stopped = true
      invalidate()
      await Promise.allSettled(working)
    },
  }
}
