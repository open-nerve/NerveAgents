import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type {
  Machine,
  ToolCapability,
  ToolDetail,
  ToolDetailResponse,
  ToolReadFailure,
  ToolRow,
} from '@nerveagents/protocol'
import { api, ApiError, onUnauthorized } from '../api/client.js'
import type { LiveSocket } from '../api/ws.js'
import type { HistoryView } from './history.js'

export type DetailContext = Pick<
  HistoryView,
  | 'session'
  | 'epoch'
  | 'generation'
  | 'confirmed'
  | 'subscribed'
  | 'mismatch'
  | 'removed'
  | 'error'
  | 'records'
  | 'members'
>
export type Pane = {
  loading?: boolean
  finished?: boolean
  detail?: ToolDetail
  // 前三种是网页根据概览和当前连接给出的说明，不属于查询接口的失败码。
  reason?: 'overview_only' | 'syncing' | 'reader_not_ready' | ToolReadFailure
}

const id = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/
const running = (row: ToolRow) => ['pending', 'running'].includes(row.body.summary.status)
const supported = (capability?: ToolCapability) =>
  !!capability && capability !== 'unknown' && capability !== 'unsupported'

function reader(machine: Machine, row: ToolRow) {
  const matching = machine.toolReaders?.filter((item) => item.kind === row.body.reader)
  return matching?.length === 1 ? matching[0] : undefined
}

function changed(previous: Machine, current: Machine, row: ToolRow) {
  const before = reader(previous, row),
    after = reader(current, row)
  return before?.runtime !== after?.runtime || before?.history !== after?.history
}

function capabilityReason(machine: Machine, row: ToolRow, phase: 'runtime' | 'history') {
  const recorded = row.body.summary[phase]
  const current = reader(machine, row)?.[phase]
  if (recorded === 'unsupported' || current === 'unsupported') return 'unsupported'
  if (!supported(recorded) || !supported(current)) return 'reader_not_ready'
}

function unavailable(machine: Machine, row: ToolRow): Pane['reason'] {
  const { availability } = row.body
  if (availability === 'ambiguous' || availability === 'deleted') return availability
  if (machine.status === 'needs_upgrade') return 'upgrade_required'
  if (machine.status !== 'online') return 'offline'
  // 概览中的 unavailable 表示无法定位，不代表向 Edge 读取了一次并失败。
  if (availability === 'unavailable' || !id.test(row.body.callKey)) return 'overview_only'
  if (availability === 'pending') return 'syncing'
  if (availability !== 'available') return availability
  return capabilityReason(machine, row, running(row) ? 'runtime' : 'history')
}

// 同一段的修订号随任意成员变化。在新版成员到达前，旧行不能再发起请求。
function context(view: DetailContext, machine: Machine, online: boolean) {
  const segments = new Map<string, string>()
  const ended = new Set<string>()
  for (const row of view.records) {
    if (row.kind === 'segment') segments.set(row.recordId, row.revision)
    if (row.kind === 'turn_end') ended.add(row.turnId)
  }
  const finished = (row: ToolRow) =>
    running(row) && (ended.has(row.turnId) || row.turnId !== view.session?.currentTurn?.id)
  const verified = !!(
    online &&
    view.subscribed &&
    !view.mismatch &&
    !view.removed &&
    !view.error &&
    view.confirmed &&
    view.session &&
    view.epoch &&
    id.test(view.session.id) &&
    id.test(view.epoch)
  )
  const reason = (row: ToolRow): Pane['reason'] => {
    const denied = unavailable(machine, row)
    if (denied) return denied
    if (finished(row)) return 'finished'
    const page = view.members.get(row.segmentId)
    if (
      !verified ||
      !page?.revision ||
      page.error ||
      page.loading ||
      segments.get(row.segmentId) !== page.revision
    )
      return 'syncing'
  }
  return { view, machine, reason, verified, segments, finished }
}
type Context = ReturnType<typeof context>

interface Selection {
  row: ToolRow
  sessionId: string
  epoch: string
  machineId: string
  generation: number
}

function valid(detail?: ToolDetail): detail is ToolDetail {
  if (
    !detail ||
    !['runtime', 'history'].includes(detail.source) ||
    typeof detail.capturedAt !== 'string' ||
    !Number.isFinite(Date.parse(detail.capturedAt)) ||
    !['unknown', 'partial', 'complete'].includes(detail.nativeCoverage) ||
    typeof detail.truncated !== 'boolean' ||
    !Array.isArray(detail.blocks) ||
    !detail.blocks.length ||
    detail.blocks.length > 10_000 ||
    (detail.durationMs !== undefined &&
      (!Number.isSafeInteger(detail.durationMs) || detail.durationMs < 0)) ||
    (detail.exitCode !== undefined && !Number.isSafeInteger(detail.exitCode))
  )
    return false
  return detail.blocks.every(
    (b) =>
      b &&
      ['command', 'arguments', 'output', 'change', 'result', 'error'].includes(b.kind) &&
      (b.state === 'present'
        ? typeof b.text === 'string' && b.text.length > 0
        : b.text === undefined &&
          ['not_received', 'not_supported', 'empty', 'missing', 'omitted'].includes(b.state)),
  )
}

const failures = [
  'unsupported',
  'offline',
  'upgrade_required',
  'busy',
  'timeout',
  'unavailable',
  'not_found',
  'deleted',
  'ambiguous',
  'stale',
  'finished',
  'cancelled',
] satisfies ToolReadFailure[]
function check(answer: ToolDetailResponse, target: Selection, machine: Machine): Pane {
  const { row, sessionId, epoch } = target
  if (
    answer?.view !== 2 ||
    answer.epoch !== epoch ||
    answer.sessionId !== sessionId ||
    answer.callKey !== row.body.callKey
  )
    return { reason: 'stale' }
  if (answer.ok === false && !answer.detail && answer.reason && failures.includes(answer.reason))
    return { reason: answer.reason }
  const { detail } = answer
  if (answer.ok !== true || answer.reason !== undefined || !valid(detail))
    return { reason: 'unavailable' }
  if (detail.source === 'runtime' && !running(row)) return { reason: 'stale' }
  // Edge 可能比中心先确认工具已经结束。只允许真实可回看的行切换到历史。
  if (detail.source === 'history') {
    const reason = capabilityReason(machine, row, 'history')
    if (reason) return { reason }
  }
  return { detail }
}

function failure(error: unknown): ToolReadFailure {
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout'
  if (error instanceof ApiError) {
    if (error.status === 429) return 'busy'
    if (error.status === 404) return 'not_found'
    if (error.code === 'machine_offline') return 'offline'
    if (error.code === 'invalid_request') return 'stale'
  }
  return 'unavailable'
}

// 每个已登录页面、每次挂载独立持有一份详情，既不加入查询缓存也不合并到历史。
class Reader {
  private scope!: Context
  private notify: (() => void) | undefined
  private selection: Selection | undefined
  private pane: Pane | undefined
  private controller: AbortController | undefined
  constructor(private readonly socket: LiveSocket) {}
  snapshot = () => this.pane
  private publish(next?: Pane) {
    if (next === this.pane) return
    this.pane = next
    this.notify?.()
  }
  private stop() {
    this.controller?.abort()
    this.controller = undefined
  }
  close = () => {
    this.stop()
    this.selection = undefined
    this.publish()
  }
  subscribe = (notify: () => void) => {
    this.notify = notify
    const unsubscribe = this.socket.listen((event) => {
      const selected = this.selection
      if (!selected) return
      if (
        (event.type === 'session_removed' && event.sessionId === selected.sessionId) ||
        (event.type === 'subscribed' && event.session.id === selected.sessionId) ||
        (event.type === 'machine_removed' && event.machineId === selected.machineId) ||
        (event.type === 'machine' &&
          event.machine.id === selected.machineId &&
          (unavailable(event.machine, selected.row) ||
            changed(this.scope.machine, event.machine, selected.row)))
      )
        this.close()
    })
    const stop = this.socket.onStatus(() => {
      if (this.socket.getStatus() !== 'online') this.close()
    })
    const logout = onUnauthorized(this.close)
    window.addEventListener('pagehide', this.close)
    return () => {
      this.notify = undefined
      unsubscribe()
      stop()
      logout()
      window.removeEventListener('pagehide', this.close)
      this.close()
    }
  }
  update(scope: Context) {
    const previous = this.scope
    this.scope = scope
    const selected = this.selection
    if (!selected) return
    const { view, machine } = scope
    if (
      !scope.verified ||
      view.generation !== selected.generation ||
      view.epoch !== selected.epoch ||
      view.session?.id !== selected.sessionId ||
      machine.id !== selected.machineId ||
      this.socket.getStatus() !== 'online'
    )
      return this.close()
    const original = selected.row
    if (changed(previous.machine, machine, original)) return this.close()
    const page = view.members.get(original.segmentId)
    const row = page?.records.find((r) => r.recordId === original.recordId)
    if (
      row?.kind !== 'tool_call' ||
      row.turnId !== original.turnId ||
      row.segmentId !== original.segmentId ||
      row.body.callKey !== original.body.callKey ||
      row.body.reader !== original.body.reader
    )
      return this.close()
    const denied = unavailable(machine, row) ?? (scope.finished(row) ? 'finished' : undefined)
    if (
      denied === 'ambiguous' ||
      denied === 'deleted' ||
      denied === 'upgrade_required' ||
      denied === 'offline'
    )
      return this.close()
    if (!page?.revision || page.error || !scope.segments.has(row.segmentId)) return this.close()
    // 已显示的运行片段在结束时只作对照，后续查询之前先清除，不能自动替换成原生结果。
    if (this.pane?.finished || (running(original) && (!running(row) || scope.finished(row)))) {
      this.stop()
      this.selection = { ...selected, row }
      if (this.pane?.detail?.source === 'history') {
        if (denied && denied !== 'finished') this.close()
        return
      }
      // 终态与历史定位可能分两次确认。定位就绪时只更新按钮，仍由用户主动查看。
      if (!this.pane?.finished || this.pane.reason !== denied)
        this.publish({
          finished: true,
          ...(this.pane?.detail && { detail: this.pane.detail }),
          ...(denied && { reason: denied }),
        })
      return
    }
    if (denied && !this.pane?.finished) return this.close()
    if (row.revision !== original.revision) {
      this.stop()
      this.selection = { ...selected, row }
      this.publish({ reason: 'stale' })
    }
  }
  private current(row: ToolRow) {
    return this.scope.view.members
      .get(row.segmentId)
      ?.records.find((r) => r.recordId === row.recordId)
  }
  open = (row: ToolRow) => {
    const { view, reason, machine } = this.scope
    if (
      !this.notify ||
      this.socket.getStatus() !== 'online' ||
      this.current(row) !== row ||
      reason(row) ||
      !view.epoch ||
      !view.session
    )
      return
    this.stop()
    const target = (this.selection = {
      row,
      sessionId: view.session.id,
      epoch: view.epoch,
      machineId: machine.id,
      generation: view.generation,
    })
    const request = (this.controller = new AbortController())
    this.publish({ loading: true })
    const finish = (pane: Pane) => {
      if (this.controller !== request || request.signal.aborted) return
      this.controller = undefined
      if (this.socket.getStatus() !== 'online') return this.close()
      this.publish(pane)
    }
    void api
      .request<ToolDetailResponse>(
        'POST',
        '/sessions/' + target.sessionId + '/tools/' + row.body.callKey + '/detail',
        { view: 2, epoch: target.epoch },
        { retry: false, signal: request.signal },
      )
      .then(
        (answer) => finish(check(answer, target, machine)),
        (error) => finish({ reason: failure(error) }),
      )
  }
  refresh = () => {
    if (!this.selection) return
    const row = this.current(this.selection.row)
    if (row?.kind === 'tool_call') this.open(row)
  }
  get selected() {
    return this.selection?.row
  }
}

export function useToolDetail(
  view: DetailContext,
  machine: Machine,
  online: boolean,
  socket: LiveSocket,
) {
  const scope = useMemo(() => context(view, machine, online), [view, machine, online])
  const reader = useMemo(() => new Reader(socket), [socket])
  const pane = useSyncExternalStore(reader.subscribe, reader.snapshot)
  useLayoutEffect(() => reader.update(scope), [reader, scope])
  const selected = reader.selected
  const page = selected && view.members.get(selected.segmentId)
  const changing =
    selected && page && (page.loading || page.revision !== scope.segments.get(selected.segmentId))
  return {
    selected,
    pane: changing ? { loading: true } : pane,
    reason: scope.reason,
    open: reader.open,
    refresh: reader.refresh,
    close: reader.close,
  }
}
