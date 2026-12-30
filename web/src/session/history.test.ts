import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { AccountContext } from '../app/live.js'
import { useHistorySession } from './useHistorySession.js'
import { useActions } from './useActions.js'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  ApprovalRow,
  CenterToWebV2,
  ChangesPage,
  HistoryPage,
  HistoryRecord,
  PendingPage,
  SegmentMember,
  SegmentPage,
  SegmentRow,
  Session,
  TimelineChange,
  ToolRow,
  TurnCoverage,
} from '@nerveagents/protocol'
import { api, ApiError } from '../api/client.js'
import type { LiveSocket, LiveStatus } from '../api/ws.js'
import {
  expectHistory,
  expectLateFinish,
  expectMismatch,
  expectRecovered,
  expectRecovery,
  historyInput,
  identityInput,
  type HistoryView as Expected,
} from './history-cases.js'
import { History, type HistoryView } from './history.js'

const data = structuredClone(historyInput)
const { at, turnId } = data.cards[0]!
const session: Session = {
  id: 's',
  projectId: 'p',
  agent: 'codex',
  title: null,
  createdAt: at,
  updatedAt: at,
  chosenOptions: {},
  options: null,
  currentTurn: { id: turnId, index: 1, status: 'awaiting_approval', startedAt: at, endedAt: null },
}
const base = (n: number, revision = data.revision) => ({
  recordId: String(n),
  turnId,
  at,
  revision,
})
function segment(n: number, revision = 8): SegmentRow {
  const group = n === 10
  const failed = n < 6 && revision >= 9
  const running = (n < 6 && revision < 9) || (group && revision < 11)
  const changed = Math.min(revision, group ? 11 : n === 6 ? 10 : 9)
  return {
    ...base(n, String(group && revision >= 13 ? 13 : changed)),
    kind: 'segment',
    body: {
      lastRecordId: group ? '300' : String(n),
      ...(group ? (revision >= 12 ? { closedBy: '301' } : {}) : { closedBy: String(n + 1) }),
      calls: group ? 287 : 1,
      queued: 0,
      running: Number(running),
      failed: Number(failed),
      cancelled: Number(group),
      unknown: Number(group),
      succeeded: group ? 285 - Number(running) : Number(!failed && !running),
      approvals: group ? 3 : 0,
      pending: group && revision < 13 ? 2 : 0,
      refused: Number(group),
      answered: 0,
      approved: Number(group && revision >= 13),
      expired: Number(group && revision >= 13),
    },
  }
}
function tool(n: number, status: string, revision: number): ToolRow {
  return {
    ...base(n, segment(Math.min(n, 10), revision).revision),
    kind: 'tool_call',
    segmentId: String(Math.min(10, n)),
    body: {
      callKey: 'c' + n,
      approvals: [],
      availability: n === 6 && revision >= 10 ? 'available' : 'unsupported',
      summary: {
        action: 'other',
        status: status as ToolRow['body']['summary']['status'],
        runtime: 'unknown',
        history: 'unknown',
      },
    },
  }
}
function members(n: number, revision: number): SegmentMember[] {
  if (n !== 10)
    return [tool(n, n === 6 ? 'succeeded' : revision >= 9 ? 'failed' : 'running', revision)]
  return [
    ...data.tools
      .filter((t) => t.id >= 10)
      .map((t) => tool(t.id, t.id === 10 && revision >= 11 ? 'succeeded' : t.status, revision)),
    ...cards(revision),
  ].sort((a, b) => Number(a.recordId) - Number(b.recordId))
}
function cards(revision: number): ApprovalRow[] {
  return data.cards.map(({ id, body }) => ({
    ...base(id, segment(10, revision).revision),
    kind: 'approval',
    segmentId: '10',
    body: {
      ...body,
      ...(revision >= 11 && id === 109 ? { detail: { command: data.changes[2]!.extra! } } : {}),
      state:
        revision >= 13 && id !== 12
          ? id === 13
            ? { status: 'expired' }
            : { status: 'answered', optionId: 'yes' }
          : body.state,
    },
  }))
}
const message = (n: number, revision: string): HistoryRecord => ({
  ...base(n, revision),
  kind: 'agent_message',
  messageId: 'm' + n,
  body: { text: 'ok' },
})
function main(revision: number): HistoryRecord[] {
  const rows: HistoryRecord[] = [
    { ...base(data.user), kind: 'user_message', body: { text: 'start' } },
    ...data.messages.flatMap((n) => [segment(n - 1, revision), message(n, '8')]),
    segment(10, revision),
    { ...base(data.notice), kind: 'notice', body: { code: 'machine_offline', message: 'offline' } },
  ]
  if (revision >= 12) rows.push(message(301, '12'))
  if (revision >= 13)
    rows.push(
      { ...base(data.end.id, '13'), kind: 'turn_end', body: { reason: 'cancelled' } },
      {
        ...base(data.next.user, '13'),
        turnId: 'next',
        kind: 'user_message',
        body: { text: 'next' },
      },
      ...data.next.messages.map((n) => ({ ...message(n, '13'), turnId: 'next' })),
      {
        ...base(data.next.end, '13'),
        turnId: 'next',
        kind: 'turn_end',
        body: { reason: 'completed' },
      },
    )
  return rows
}
const coverage = (n: number): TurnCoverage[] => [
  {
    kind: 'turn',
    turnId,
    revision: n >= 9 ? '9' : '8',
    body: { coverage: n >= 9 ? 'complete' : 'pending' },
  },
  ...(n >= 13
    ? [
        {
          kind: 'turn',
          turnId: 'next',
          revision: '13',
          body: { coverage: 'complete', finalRecordId: '305' },
        } as const,
      ]
    : []),
]
function page<T extends { recordId: string }>(records: T[], hasBefore = false, hasAfter = false) {
  return {
    records,
    page: {
      hasBefore,
      hasAfter,
      ...(records.length ? { first: records[0]!.recordId, last: records.at(-1)!.recordId } : {}),
    },
  }
}
function gate() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks()
})

// 实际请求由网页生成。每个响应在发起请求时取一份快照，再独立决定何时交付。
function harness() {
  const listeners = new Set<(event: CenterToWebV2) => void>()
  const observers = new Set<() => void>()
  let status: LiveStatus = 'online'
  const center = {
    revision: 8,
    epoch: 'old',
    requests: [] as URL[],
    retries: 0,
    online(value: LiveStatus) {
      status = value
      for (const fn of observers) fn()
    },
    send(event: CenterToWebV2) {
      for (const fn of listeners) fn(event)
    },
    subscribe() {
      this.online('online')
      this.send({
        type: 'subscribed',
        session,
        view: 2,
        epoch: this.epoch,
        revision: String(this.revision),
      })
    },
    hint(revision = String(center.revision)) {
      this.send({ type: 'timeline_changed', sessionId: 's', view: 2, epoch: this.epoch, revision })
    },
    intercept: ((_url: URL, value: unknown) => value) as (url: URL, value: unknown) => unknown,
  }
  const socket: LiveSocket = {
    start: () => () => {},
    subscribe: () => () => {},
    getStatus: () => status,
    listen(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    onStatus(fn) {
      observers.add(fn)
      return () => observers.delete(fn)
    },
    mismatch() {
      center.online('mismatch')
    },
    reconnect() {
      center.retries++
      center.online('reconnecting')
    },
  }
  const errors: string[] = []
  vi.spyOn(api, 'request').mockImplementation(async (method, path) => {
    if (path === '/sessions/s') return session
    if (method === 'POST') throw new ApiError('command_result_unknown')
    const url = new URL(path, 'http://localhost')
    center.requests.push(url)
    const q = url.searchParams
    const header = { view: 2, epoch: center.epoch, revision: String(center.revision) } as const
    if (method !== 'GET' || q.get('view') !== '2' || q.get('epoch') !== center.epoch)
      errors.push(path)
    function reply(): HistoryPage | SegmentPage | PendingPage | ChangesPage {
      const n = center.revision
      const after = q.get('after'),
        before = q.get('before')
      switch (url.pathname) {
        case '/sessions/s/records': {
          const records = main(n).filter((r) =>
            before ? Number(r.recordId) < Number(before) : Number(r.recordId) >= data.firstMain,
          )
          return {
            ...header,
            ...page(records, !before, !!before),
            segments: [],
            turns: coverage(n),
          }
        }
        case '/sessions/s/approvals/pending': {
          const pending = cards(n).filter(
            (r) => r.body.state.status === 'pending' && Number(r.recordId) > Number(after),
          )
          return { ...header, ...page(pending.slice(0, 1), !!after, pending.length > 1) }
        }
        case '/sessions/s/timeline/changes': {
          const upper = Number(q.get('upper') ?? n)
          const changes: TimelineChange[] = [
            segment(2, 9),
            segment(4, 9),
            coverage(9)[0]!,
            segment(6, 10),
            segment(10, 11),
            message(301, '12'),
          ].filter((r) => Number(r.revision) > Number(after) && Number(r.revision) <= upper)
          const cursor = (r: TimelineChange) =>
            r.kind === 'turn'
              ? { revision: r.revision, kind: r.kind, turnId: r.turnId }
              : { revision: r.revision, kind: r.kind, recordId: r.recordId }
          const next = q.get('next')
          const i = next ? changes.findIndex((r) => JSON.stringify(cursor(r)) === next) + 1 : 0
          if (next && !i) errors.push(path)
          return {
            ...header,
            upper: String(upper),
            changes: changes.slice(i, i + 1),
            ...(i + 1 < changes.length ? { next: cursor(changes[i]!) } : {}),
          }
        }
        default: {
          const id = Number(url.pathname.match(/segments\/(\d+)\/records$/)?.[1])
          if (!id) throw new Error('未知路径')
          const rows = members(id, n).filter((r) => Number(r.recordId) > Number(after))
          const limit = n < 11 ? data.budget : data.budget - 100
          return {
            ...header,
            ...page(rows.slice(0, limit), !!after, rows.length > limit),
            segment: segment(id, n),
          }
        }
      }
    }
    return center.intercept(url, reply())
  })
  const reader = new History('s', socket)
  const states: HistoryView[] = []
  const stop = reader.connect(() => states.push(reader.snapshot()))
  cleanups.push(() => {
    stop()
    expect(errors).toEqual([])
  })
  return { center, states, read: reader.snapshot, socket, stop }
}

const until = async (assert: () => boolean) =>
  vi.waitFor(() => expect(assert()).toBe(true), { interval: 3, timeout: 4000 })
const stats = (r: SegmentRow) => {
  const {
    calls,
    running,
    failed,
    cancelled,
    unknown,
    approvals,
    pending,
    approved,
    refused,
    expired,
  } = r.body
  return {
    id: r.recordId,
    calls,
    running,
    failed,
    cancelled,
    unknown,
    approvals,
    pending,
    approved,
    refused,
    expired,
  }
}
function summary(view: HistoryView, id: string) {
  const row = view.records.find((r) => r.recordId === id)
  if (row?.kind !== 'segment') throw new Error('缺段 ' + id)
  return row
}
function first(view: HistoryView, id: string) {
  const row = view.members.get(id)?.records[0]
  if (row?.kind !== 'tool_call') throw new Error('缺调用 ' + id)
  return row
}

it('V04 变化、上翻、首次展开、成员和待办各自重试，主列表只确认完整上界', async () => {
  const { center, read, states } = harness()
  expect(center.requests).toHaveLength(0)
  center.subscribe()
  await until(() => read().confirmed === '8' && read().pending.length === 2)
  await read().loadMembers('10')
  await read().loadMembers('6')
  const initialStats = stats(summary(read(), '10'))
  const { recovery } = data
  const late = gate(),
    change = gate()
  let changePage = 0,
    memberPage = 0,
    inserted = false
  const upper: string[] = []
  center.intercept = async (url, value) => {
    const q = url.searchParams
    if (
      (value as HistoryPage).revision === '8' &&
      (q.has('before') || url.pathname.includes('/segments/' + recovery.delayFirstSegment + '/'))
    )
      await late.wait
    if (url.pathname.endsWith('/changes') && q.get('after') === '8') {
      upper.push((value as ChangesPage).upper)
      if (++changePage === 1) {
        await change.wait
        center.revision = Number(recovery.afterFirstObject)
        inserted = true
        for (const n of recovery.hints) center.hint(n)
      }
      if (changePage === recovery.failChangePage) throw new ApiError('internal')
    }
    if (url.pathname.includes('/segments/10/') && ++memberPage === recovery.failMemberPage)
      throw new ApiError('internal')
    return value
  }
  const older = read().loadOlder(),
    open = read().loadMembers(recovery.delayFirstSegment)
  center.revision = Number(recovery.memberFirst)
  await read().loadMembers('10', 'refresh')
  const confirmed = [read().confirmed!]
  const ids = () =>
    read()
      .members.get('10')!
      .records.map((r) => r.recordId)
  const partial = {
    gap: !!read().members.get('10')!.error,
    enabled: !!read().pendingRevision && read().subscribed,
    ids: ids(),
  }
  await read().loadMembers('10', 'refresh')
  const lateFinish = first(read(), '10')
  expectLateFinish({ id: lateFinish.recordId, status: lateFinish.body.summary.status })
  center.hint()
  await until(() => changePage === 1)
  change.release()
  await until(() => !!read().error)
  expect(inserted).toBe(true)
  confirmed.push(read().confirmed!)
  const retry = !!read().error
  await read().refresh()
  await until(() => read().confirmed === '12' && !read().members.get('6')?.loading)
  for (const snapshot of states)
    if (snapshot.confirmed && BigInt(snapshot.confirmed) > BigInt(confirmed.at(-1)!))
      confirmed.push(snapshot.confirmed)
  const early = read()
    .records.filter((r) => r.recordId === '2')
    .map((r) => r.recordId)
  late.release()
  await Promise.all([older, open])
  expectRecovered(
    ['4', '6'].map((id) => {
      const row = first(read(), id)
      return [row.recordId, row.body.summary.status, row.body.availability === 'available']
    }),
  )
  const {
    recordId: id,
    revision,
    body: { failed },
  } = summary(read(), '2')
  expectRecovery({
    confirmed,
    upper,
    early,
    partial,
    retry,
    initialStats,
    archive: { id, revision, failed },
    retained: read().members.has('4'),
    window: ids(),
  })
})

function visible(snapshot: HistoryView): Expected {
  const rows = new Map<string, string>()
  const segments = [],
    readable: string[] = []
  for (const row of snapshot.records) {
    if (row.kind === 'segment') {
      segments.push(stats(row))
      for (const m of snapshot.members.get(row.recordId)!.records) {
        if (m.kind === 'approval')
          rows.set(m.recordId, m.body.state.optionId ?? m.body.state.status)
        else {
          rows.set(m.recordId, m.body.summary.status)
          if (m.body.availability === 'available') readable.push(m.recordId)
        }
      }
    } else
      rows.set(
        row.recordId,
        row.kind === 'user_message'
          ? 'user'
          : row.kind === 'agent_message'
            ? 'message'
            : row.kind === 'turn_end'
              ? row.body.reason
              : row.kind,
      )
  }
  return {
    rows: [...rows].sort(([a], [b]) => Number(a) - Number(b)).map(([k, v]) => k + ':' + v),
    segments,
    readable,
    coverage: snapshot.turns.get(turnId)!.body.coverage,
    pending: snapshot.pending.map((c) => c.body.approvalId),
    final: [...snapshot.turns.values()].flatMap((t) => t.body.finalRecordId ?? []),
    rejected: [...snapshot.turns.values()].flatMap((t) => t.body.rejectedApprovalId ?? []),
  }
}
it('V04 无通知重连仍核对完整可见范围、审批和状态，结果与重载一致', async () => {
  const { read, center } = harness()
  async function load() {
    await until(() => !!read().confirmed && !!read().pendingRevision)
    await read().loadOlder()
    for (const id of ['2', '4', '6', '10']) await read().loadMembers(id)
    while (read().members.get('10')?.hasAfter) await read().loadMembers('10', 'after')
  }
  center.subscribe()
  await load()
  center.online('reconnecting')
  center.revision = 13
  center.subscribe()
  expect(read().pendingRevision).toBeUndefined()
  await until(
    () =>
      read().confirmed === '13' &&
      read().members.get('10')?.revision === '13' &&
      read().pendingRevision === '13',
  )
  const after = visible(read())
  const reloaded = harness()
  reloaded.center.revision = 13
  reloaded.center.subscribe()
  await until(() => reloaded.read().confirmed === '13')
  await reloaded.read().loadOlder()
  for (const id of ['2', '4', '6', '10']) await reloaded.read().loadMembers(id)
  while (reloaded.read().members.get('10')?.hasAfter)
    await reloaded.read().loadMembers('10', 'after')
  expectHistory(after, visible(reloaded.read()))
})

it.each(identityInput.missingView)('缺少%s回显时禁止操作并停止重试', async (where) => {
  const { center, read } = harness()
  const { draft } = structuredClone(identityInput)
  if (where === '订阅') center.send({ type: 'subscribed', session } as CenterToWebV2)
  else {
    center.intercept = (url, value) =>
      url.pathname.endsWith('/records') ? { ...(value as HistoryPage), view: undefined } : value
    center.subscribe()
  }
  await until(() => read().mismatch)
  expectMismatch({
    draft,
    enabled: read().subscribed,
    mismatch: read().mismatch,
    retries: center.retries,
  })
})

it.each(['同号换库', '同代断线', '修订倒退'])(
  '%s 后只接收本次订阅的同号结果，重核前不准审批',
  async (mode) => {
    const { before, after } = structuredClone(identityInput)
    const { read, center } = harness()
    const old = gate(),
      current = gate()
    let source = before
    center.intercept = async (url, value) => {
      const which = source
      if (url.pathname.includes('/segments/')) {
        const response = value as SegmentPage
        const row = response.records[0] as ToolRow
        row.body.callKey = which.call
        if (which === before) await old.wait
      }
      if (url.pathname.endsWith('/pending')) {
        const response = value as PendingPage
        const row = response.records[0]!
        if (row.recordId === '13') row.body.approvalId = which.card
        if (which !== before) await current.wait
      }
      return value
    }
    center.epoch = before.epoch
    center.subscribe()
    await until(() => read().confirmed === '8' && !!read().pendingRevision)
    const oldRead = read().loadMembers(before.id),
      previous = read()
    center.online('reconnecting')
    expect(read().subscribed).toBe(false)
    expect(read().pendingRevision).toBeUndefined()
    source = mode === '同号换库' ? after : { ...before }
    center.epoch = source.epoch
    if (mode === '修订倒退') {
      center.revision = 7
      const copy = center.intercept
      center.intercept = (url, value) => {
        if (url.pathname.endsWith('/records')) {
          const v = value as HistoryPage
          for (const row of [...v.records, ...(v.turns ?? []), ...(v.segments ?? [])])
            row.revision = '7'
          if ('segment' in v) (v.segment as SegmentRow).revision = '7'
        }
        return copy(url, value)
      }
    }
    center.subscribe()
    await until(() => read().confirmed === String(center.revision))
    expect(read().generation).toBeGreaterThan(previous.generation)
    expect(read().pendingRevision).toBeUndefined()
    expect(previous.applyOptions(session)).toBe(false)
    current.release()
    await until(() => !!read().pendingRevision)
    await read().loadMembers(source.id)
    expect(first(read(), '10').body.callKey).toBe(source.call)
    expect(read().pending.map((row) => row.body.approvalId)).toContain(source.card)
    const currentSnapshot = read()
    old.release()
    await oldRead
    expect(read()).toBe(currentSnapshot)
  },
)

it('同一段持续追加时，慢网先展示已读成员和只读待办，不用旧页解锁或倒退统计', async () => {
  const { center, read } = harness()
  const waves = Array.from({ length: 4 }, () => ({ hold: gate(), reads: 0 }))
  center.intercept = async (url, value) => {
    const { view, epoch, revision } = value as HistoryPage
    const head = { view, epoch, revision }
    const index = Number(revision) - 8
    const wave = waves[index]!
    const card: ApprovalRow = {
      ...cards(8)[1]!,
      ...(index === 3 && { revision, answerCommandId: 'busy' }),
    }
    const items: SegmentMember[] = [
      tool(10, 'running', 8),
      card,
      ...Array.from({ length: index }, (_, i) => tool(14 + i, 'succeeded', 8)),
    ]
    const section = segment(10)
    section.revision = revision
    section.body = {
      ...section.body,
      lastRecordId: items.at(-1)!.recordId,
      calls: index + 1,
      succeeded: index,
      approvals: 1,
      pending: 1,
      unknown: 0,
      cancelled: 0,
      refused: 0,
    }
    if (url.pathname.endsWith('/changes')) return { ...head, upper: revision, changes: [section] }
    if (url.pathname.endsWith('/pending') || url.pathname.includes('/segments/10/')) {
      wave.reads++
      await wave.hold.wait
      return url.pathname.endsWith('/pending')
        ? { ...head, ...page([card]) }
        : { ...head, ...page(items), segment: section }
    }
    return { ...head, ...page([section]), segments: [], turns: coverage(8) }
  }
  center.subscribe()
  await until(() => read().confirmed === '8')
  const open = read().loadMembers('10')
  for (let n = 0; n < waves.length - 1; n++) {
    await until(() => waves[n]!.reads === 2)
    center.revision++
    center.hint()
    await until(() => read().confirmed === String(center.revision))
    waves[n]!.hold.release()
    await until(() => waves[n + 1]!.reads === 2)
    expect(summary(read(), '10').body.calls).toBe(n + 2)
    expect(read().members.get('10')?.records).toHaveLength(n + 2)
    expect(read().members.get('10')).toMatchObject({ loading: true, revision: String(n + 8) })
    expect(read().pendingPreview.get('first')?.recordId).toBe('13')
    expect(read().pendingRevision).toBeUndefined()
    expect(read().pending).toEqual([])
  }
  waves.at(-1)!.hold.release()
  await open
  await until(() => read().pendingRevision === '11')
  expect(read().pendingPreview.size).toBe(0)
  expect(read().pending[0]?.answerCommandId).toBe('busy')
  expect(read().members.get('10')).toMatchObject({ loading: false, revision: '11' })
  expect(read().members.get('10')?.records[1]).toBe(read().pending[0])
})

it.each(['占用', '失效', '移出待办', '释放', '主表迟到时释放'])(
  '慢网追赶时收到较新卡片的%s证据，旧窗口不能让用户重复答复',
  async (state) => {
    const { center, read, socket } = harness()
    const slow = gate(),
      fresh = gate()
    const release = state.endsWith('释放')
    const expanded = state === '失效' || release
    const gone = state === '失效' || state === '移出待办'
    center.intercept = async (url, value) => {
      const { view, epoch, revision } = value as HistoryPage
      const n = Number(revision)
      const head = { view, epoch, revision }
      const section = segment(10, n)
      if (url.pathname.endsWith('/changes')) {
        if (n === 10 && state === '主表迟到时释放') await fresh.wait
        return { ...head, upper: revision, changes: [section] }
      }
      const [, first, target] = cards(8)
      const changed: ApprovalRow = {
        ...first!,
        revision: n === 8 ? '8' : '9',
        ...((n === 8 ? release : state === '占用') && { answerCommandId: 'busy' }),
        ...(gone && n > 8 && { body: { ...first!.body, state: { status: 'expired' } } }),
      }
      if (n === 9) await slow.wait
      if (n === 10) await fresh.wait
      if (url.pathname.endsWith('/pending'))
        return { ...head, ...page(gone && n > 8 ? [target!] : [changed, target!]) }
      if (url.pathname.includes('/segments/10/')) {
        const entries = members(10, 8).map((r) => (r.recordId === changed.recordId ? changed : r))
        return { ...head, ...page(entries), segment: section }
      }
      return value
    }
    center.subscribe()
    await until(() => read().confirmed === '8' && read().pendingRevision === '8')
    if (expanded) await read().loadMembers('10')
    for (const rev of [9, 10]) {
      center.revision = rev
      center.hint()
      if (rev !== 10 || state !== '主表迟到时释放')
        await until(() => read().confirmed === String(rev))
    }
    slow.release()
    await until(
      () => read().pendingIssued === 3 && (!expanded || read().members.get('10')?.revision === '9'),
    )
    const { result, rerender, unmount } = renderHook(() =>
      useActions({
        history: read(),
        online: true,
        session,
        socket,
        refresh: read().refresh,
        applyOptions: read().applyOptions,
      }),
    )
    expect(result.current.canAnswer('target')).toBe(true)
    expect(result.current.canAnswer('first')).toBe(false)
    await act(async () => result.current.answer('first', 'yes'))
    expect(vi.mocked(api.request).mock.calls.some(([method]) => method === 'POST')).toBe(false)
    expect(read().pendingRevision).toBe('8')
    if (state === '失效') expect(read().cards.get('first')?.body.state.status).toBe('expired')
    else if (state === '移出待办') expect(read().pendingPreview.has('first')).toBe(true)
    else expect(read().cards.get('first')?.answerCommandId).toBe('busy')
    fresh.release()
    await until(() => read().pendingRevision === '10')
    rerender()
    expect(result.current.canAnswer('first')).toBe(release)
    expect(read().pendingPreview.size).toBe(0)
    unmount()
  },
)

it('成员不断追新时，页外定位在下一次读取优先取目标，首个可靠窗口到达即可聚焦', async () => {
  const { center, read } = harness()
  const reads: (string | null)[] = []
  const waits = [gate(), gate(), gate()]
  center.intercept = async (url, value) => {
    const { revision } = value as HistoryPage
    const section = { ...segment(10), revision }
    if (url.pathname.endsWith('/changes'))
      return { view: 2, epoch: center.epoch, revision, upper: revision, changes: [section] }
    if (url.pathname.endsWith('/pending') && Number(revision) > 8) {
      const result = value as PendingPage
      const card = result.records.find((r) => r.recordId === '13')
      if (card) {
        card.answerCommandId = 'busy'
        card.revision = '9'
      }
    }
    if (!url.pathname.includes('/segments/')) return value
    const around = url.searchParams.get('around')
    const wait = waits[reads.length]!
    reads.push(around)
    await wait.wait
    const rows = members(10, 8)
    const window = around
      ? page(
          rows.filter((r) => Number(r.recordId) >= 250),
          true,
        )
      : page(rows.slice(0, 200), false, true)
    return { ...(value as SegmentPage), ...window, segment: section }
  }
  center.subscribe()
  await until(() => read().confirmed === '8')
  const open = read().loadMembers('10')
  await until(() => reads.length === 1)
  let focused = false
  const locate = read()
    .locate('250', '10')
    .then(() => (focused = true))
  for (let n = 0; n < 2; n++) {
    center.revision++
    center.hint()
    await until(
      () =>
        read().confirmed === String(center.revision) && read().pendingRevision === read().confirmed,
    )
    waits[n]!.release()
    await until(() => reads.length === n + 2)
    expect(reads[n + 1]).toBe('250')
    if (n === 0) {
      const row = read()
        .members.get('10')
        ?.records.find((r) => r.recordId === '13')
      expect(row).toMatchObject({ answerCommandId: 'busy', revision: '9' })
    }
  }
  expect(focused).toBe(true)
  expect(read().members.get('10')?.records[0]?.recordId).toBe('250')
  expect(read().members.get('10')?.loading).toBe(true)
  waits[2]!.release()
  await Promise.all([open, locate])
  await until(() => read().members.get('10')?.revision === '10')
  expect(read().members.get('10')?.loading).toBe(false)
})

it('待办第 2 页失败时保留原集合，主动刷新要等新发出的读取完成', async () => {
  const { center, read } = harness()
  center.subscribe()
  await until(() => read().pending.length === 2)
  const first = gate(),
    second = gate()
  let pageNo = 0
  center.intercept = async (url, value) => {
    if (url.pathname.endsWith('/pending')) {
      if (!url.searchParams.has('after')) {
        pageNo++
        if (pageNo === 2) await first.wait
        if (pageNo === 3) await second.wait
      } else if (pageNo === 1) throw new ApiError('internal')
    }
    return value
  }
  await read().refresh()
  expect(read().pending.map((r) => r.body.approvalId)).toEqual(['first', 'target'])
  expect(read().pendingRevision).toBeUndefined()
  expect(read().pendingError?.code).toBe('internal')
  const pass = read().refresh()
  await until(() => pageNo === 2)
  const pendingIssued = read().pendingIssued
  let done = false
  const refresh = read()
    .refresh()
    .then(() => (done = true))
  first.release()
  await until(() => pageNo === 3)
  expect(read().pendingRead).toBeLessThanOrEqual(pendingIssued)
  expect(done).toBe(false)
  second.release()
  await Promise.all([pass, refresh])
  expect(read().pendingRead).toBeGreaterThan(pendingIssued)
  expect(read().pendingRevision).toBe('8')
  expect(read().pendingError).toBeUndefined()
})

it('待办已占用时收到旧的空闲页，不复活原卡，也不让不同页拼成一次已核实待办', async () => {
  const { center, read, states } = harness()
  center.subscribe()
  await until(() => read().pending.length === 2)
  const old = gate(),
    fresh = gate()
  let pageNo = 0
  center.intercept = async (url, value) => {
    if (url.pathname.endsWith('/pending')) {
      const response = value as PendingPage
      const row = response.records[0]!
      if (!url.searchParams.has('after')) {
        if (++pageNo === 1) await old.wait
        else {
          row.revision = '9'
          row.answerCommandId = 'busy'
          await fresh.wait
        }
      }
    }
    return value
  }
  const refresh = read().refresh()
  await until(() => pageNo === 1)
  const start = states.length
  center.revision = 9
  center.hint()
  await until(() => read().confirmed === '9')
  old.release()
  await until(() => pageNo === 2)
  fresh.release()
  await refresh
  await until(() => read().pendingRevision === '9')
  expect(read().cards.get('first')?.answerCommandId).toBe('busy')
  expect(read().pending[0]).toBe(read().cards.get('first'))
  expect(
    states.slice(start).some((v) => v.pendingRead === 2 && v.pendingRevision !== undefined),
  ).toBe(false)
})

it.each(['换代', '倒退', '中心拒收游标'])(
  'HTTP 在新请求发出后%s，先作废连接再核对',
  async (mode) => {
    const { center, read } = harness()
    center.subscribe()
    await until(() => read().confirmed === '8')
    center.intercept = (url, value) => {
      if (!url.pathname.includes('/segments/')) return value
      if (mode === '中心拒收游标') throw new ApiError('invalid_request', 400)
      return mode === '换代'
        ? { ...(value as SegmentPage), epoch: 'new' }
        : { ...(value as SegmentPage), revision: '7' }
    }
    await read().loadMembers('10')
    expect(center.retries).toBe(1)
    expect(read().subscribed).toBe(false)
    expect(read().pendingRevision).toBeUndefined()
    expect(read().members.get('10')?.loading).toBe(false)
  },
)

it('超大修订号按整数追到相邻两次更新，主行不按字典序或浮点数排序', async () => {
  const { center, read } = harness()
  const revision = '9007199254740992',
    high = '9007199254740993'
  const ids = ['10', '99', revision, high, '9223372036854775807']
  let now = revision
  let count = 0
  center.intercept = (url) => {
    const header = { view: 2, epoch: 'old', revision: now }
    if (url.pathname.endsWith('/pending')) return { ...header, ...page([]) }
    const row = (recordId: string) => ({ ...message(1, now), recordId })
    if (url.pathname.endsWith('/records'))
      return { ...header, ...page(ids.slice(0, 2).map(row)), turns: [], segments: [] }
    count++
    return {
      ...header,
      upper: now,
      changes: [
        row(ids[4]!),
        { ...row(ids[3]!), kind: 'notice', body: { code: 'internal', message: 'ok' } },
        { ...row(ids[2]!), kind: 'user_message', body: { text: 'ok' } },
      ],
    }
  }
  center.send({ type: 'subscribed', session, epoch: 'old', view: 2, revision })
  await until(() => read().confirmed === revision)
  now = high
  for (const n of [high, revision, high]) center.hint(n)
  await until(() => read().confirmed === high)
  expect(count).toBe(1)
  expect(read().records.map((r) => r.recordId)).toEqual(ids)
})

it('变化第 2 页失败时，新回合已收到相同消息编号的片段，旧回合文字仍等完整更新后清理', async () => {
  const { center, read } = harness()
  center.subscribe()
  await until(() => read().confirmed === '8')
  const live = (turn: string, text: string) =>
    center.send({
      type: 'live',
      sessionId: 's',
      turnId: turn,
      event: { kind: 'message_delta', messageId: 'm301', offset: 0, text },
    })
  live(turnId, '旧')
  center.send({
    type: 'turn',
    sessionId: 's',
    turn: { ...session.currentTurn!, status: 'completed', endedAt: at },
  })
  center.send({
    type: 'session',
    session: { ...session, currentTurn: { ...session.currentTurn!, index: 2, id: 'next' } },
  })
  live('next', '新')
  const byTurn = () => read().messages.map((r) => [r.turnId, r.text])
  expect(byTurn()).toEqual([
    ['t', '旧'],
    ['next', '新'],
  ])
  let fault = true
  center.revision = 12
  center.intercept = (url, value) => {
    if (fault && url.searchParams.has('next')) throw new ApiError('internal')
    return value
  }
  center.hint()
  await until(() => !!read().error)
  expect(byTurn()).toEqual([
    ['t', '旧'],
    ['next', '新'],
  ])
  fault = false
  await read().refresh()
  expect(byTurn()).toEqual([['next', '新']])
  expect(
    read().records.filter((r) => r.kind === 'agent_message' && r.messageId === 'm301'),
  ).toHaveLength(1)
})

it('末页卡片增长补齐后再上翻，围绕段外审批按指定行号定位，不下载中间窗口', async () => {
  const { center, read } = harness()
  let mainReads = 0
  let middleReads = 0
  center.intercept = (url, value) => {
    if (url.pathname === '/sessions/s/records') {
      ++mainReads
      const q = url.searchParams
      const rows = main(8)
      if (q.has('before')) middleReads++
      const slice =
        q.get('around') === '10' || q.has('before')
          ? page([segment(10)], true, true)
          : page([rows.at(-1)!], true)
      return { ...(value as HistoryPage), ...slice }
    }
    if (url.pathname.endsWith('/segments/10/records')) {
      const rows = members(10, 8)
      const around = url.searchParams.get('around')
      if (around) {
        const m = rows.findIndex((r) => r.recordId === around)
        return { ...(value as SegmentPage), ...page(rows.slice(m - 1, m + 2), true, true) }
      }
    }
    return value
  }
  center.subscribe()
  await until(() => read().confirmed === '8' && read().pending.length === 2)
  const target = read().pending[1]!
  await read().locate(target.recordId, target.segmentId)
  expect(mainReads).toBe(2)
  expect(read().gapBefore).toBe('200')
  expect(
    read()
      .members.get('10')
      ?.records.map((r) => r.recordId),
  ).toEqual(['108', '109', '110'])
  expect(read().members.get('10')?.records[1]).toBe(read().pending[1])
  center.online('reconnecting')
  center.subscribe()
  await until(() => read().confirmed === '8' && !read().members.get('10')?.loading)
  expect(middleReads).toBe(0)
  expect(read().gapBefore).toBe('200')
  expect(
    read()
      .members.get('10')
      ?.records.map((row) => row.recordId),
  ).toEqual(['108', '109', '110'])
  await read().loadOlder()
  expect(middleReads).toBe(1)
  expect(read().gapBefore).toBeUndefined()
  expect(read().records.map((row) => row.recordId)).toEqual(['10', '200'])
})

it('真实两个钩子联动，审批回信丢失只重读待办，换回旧响应格式保留草稿并停用操作', async () => {
  const { socket, stop, center } = harness()
  stop()
  const value = {
    live: socket,
    me: { edgeVersion: '0.1.1', serverVersion: '0.1.1' },
    signOut: vi.fn(),
  }
  const hook = renderHook(
    () => {
      const view = useHistorySession('s')
      const actions = useActions({
        history: view,
        session: view.session ?? session,
        socket,
        online: socket.getStatus() === 'online',
        refresh: view.refresh,
        applyOptions: view.applyOptions,
      })
      return { view, actions }
    },
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(AccountContext.Provider, { value }, children),
    },
  )
  const active = () => hook.result.current.actions.canAnswer('target')
  await act(async () => center.subscribe())
  expect(active()).toBe(true)
  const { draft } = structuredClone(identityInput)
  act(() => hook.result.current.actions.setDraft(draft))
  const response = gate(),
    slow = gate()
  center.intercept = async (url, value) => {
    if (url.pathname.endsWith('/changes')) await slow.wait
    if (url.pathname.endsWith('/pending')) await response.wait
    return value
  }
  await act(async () => hook.result.current.actions.answer('target', 'yes'))
  expect(active()).toBe(false)
  await act(async () => response.release())
  expect(active()).toBe(true)
  expect(hook.result.current.view.refreshing).toBe(true)
  await act(async () => slow.release())
  expect(vi.mocked(api.request).mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1)
  center.intercept = (url, value) =>
    url.pathname.endsWith('/changes') ? { records: [], hasMore: false } : value
  await act(async () => hook.result.current.view.refresh())
  expectMismatch({
    draft: hook.result.current.actions.draft,
    mismatch: hook.result.current.view.mismatch,
    enabled: active(),
    retries: center.retries,
  })
  hook.unmount()
})

it('段版本没变时只读取未见成员，避免把每次翻页变成全段重读', async () => {
  const { read, center } = harness()
  center.subscribe()
  await until(() => read().confirmed === '8')
  await read().loadMembers('10')
  await read().loadMembers('10', 'after')
  expect(read().members.get('10')?.records).toHaveLength(290)
  expect(
    center.requests
      .filter((url) => url.pathname.includes('/segments/10/'))
      .map((url) => url.searchParams.get('after')),
  ).toEqual([null, '210'])
})

it('同代同号重连先作废旧成员查看依据，已核实的卡片来自本次读取', async () => {
  const { center, read } = harness()
  center.subscribe()
  await until(() => read().confirmed === '8' && read().pendingRevision === '8')
  await read().loadMembers('10')
  const previous = read()
  center.online('reconnecting')
  const hold = gate()
  center.intercept = async (url, value) => {
    if (url.pathname.includes('/segments/')) await hold.wait
    return value
  }
  center.subscribe()
  const immediate = read()
  await until(() => read().pendingRevision === '8' && read().confirmed === '8')
  const rechecked = read()
  hold.release()
  await until(() => !read().members.get('10')?.loading)
  expect(immediate.members.get('10')?.revision).toBeUndefined()
  expect(rechecked.members.get('10')?.revision).toBeUndefined()
  expect(rechecked.pending).toEqual(previous.pending)
  expect(rechecked.pending[0]).not.toBe(previous.pending[0])
  expect(read().members.get('10')?.revision).toBe('8')
  expect(read().members.get('10')?.records[3]).toBe(read().pending[0])
})

it('首屏只有相交段的后半页，翻页沿真实通知位置，不越过段首', async () => {
  const { center, read } = harness()
  center.intercept = (url, value) => {
    if (url.pathname !== '/sessions/s/records') return value
    const before = url.searchParams.get('before')
    return !before
      ? {
          ...(value as HistoryPage),
          ...page([main(8).at(-1)!], true),
          segments: [segment(10)],
        }
      : { ...(value as HistoryPage), ...page(main(8).slice(0, -1), false, true) }
  }
  center.subscribe()
  await until(() => read().confirmed === '8')
  expect(read().records.map((row) => row.recordId)).toEqual(['10', '200'])
  await read().loadOlder()
  expect(center.requests.at(-1)?.searchParams.get('before')).toBe('200')
  expect(read().records.map((r) => r.recordId)).toEqual([
    '1',
    '2',
    '3',
    '4',
    '5',
    '6',
    '7',
    '10',
    '200',
  ])
  expect(read().hasMore).toBe(false)
})

it('错误的变化游标不能提前发布同批的文字或抹掉断点', async () => {
  const { read, center } = harness()
  center.subscribe()
  await until(() => read().confirmed === '8')
  center.revision = 9
  center.intercept = (url, value) =>
    url.pathname.endsWith('/changes')
      ? { ...(value as ChangesPage), next: { revision: '9', kind: 'segment', recordId: '999' } }
      : value
  center.hint()
  await until(() => !!read().error)
  expect(read().confirmed).toBe('8')
  expect(read().error?.code).toBe('internal')
  center.intercept = (_, value) => value
  await read().refresh()
  expect(read().confirmed).toBe('9')
})

it('同号换库立即删除旧卡、旧成员、历史和旧位置，不等待新一代首屏', async () => {
  const { center, read } = harness()
  const { before, after } = structuredClone(identityInput)
  center.epoch = before.epoch
  center.subscribe()
  await until(() => !!read().confirmed && !!read().pendingRevision)
  expect(read().pending.map((c) => c.body.approvalId)).toEqual(['first', 'target'])
  await read().loadOlder()
  await read().loadMembers(before.id)
  expect(read().hasMore).toBe(false)
  expect(read().members.get(before.id)?.records.length).toBe(200)
  center.online('reconnecting')
  center.epoch = after.epoch
  center.subscribe()
  const waiting = read()
  expect(waiting.pending).toEqual([])
  expect(waiting.cards.size).toBe(0)
  expect(waiting.records).toEqual([])
  expect(waiting.members.size).toBe(0)
  await until(() => !!read().confirmed)
  expect(read().hasMore).toBe(true)
})

it('主列表没有任何记录仍可处理独立待办，空页之后出现的第一行不会被跳过', async () => {
  const { center, read } = harness()
  center.intercept = (url, value) => {
    if (url.pathname === '/sessions/s/records')
      return { ...(value as HistoryPage), ...page([]), segments: [], turns: [] }
    if (url.pathname.endsWith('/changes'))
      return { ...(value as ChangesPage), changes: [message(1, '9')], next: undefined }
    return value
  }
  center.subscribe()
  await until(() => !!read().confirmed && !!read().pendingRevision)
  expect(read().records).toEqual([])
  expect(read().pending.map((r) => r.recordId)).toEqual(['13', '109'])
  center.revision = 9
  center.hint()
  await until(() => read().confirmed === '9')
  expect(read().records.map((r) => r.recordId)).toEqual(['1'])
})

// 主窗口被一条大通知占满，10 只作为跨过通知的辅助段返回。定位窗口独立移动。
function separateWindows() {
  const h = harness()
  h.center.intercept = (url, value) => {
    if (url.pathname !== '/sessions/s/records') return value
    const id = url.searchParams.get('around')
    if (!id)
      return {
        ...(value as HistoryPage),
        ...page([main(8).at(-1)!], true),
        segments: [segment(10)],
      }
    return { ...(value as HistoryPage), ...page([segment(Number(id))], true, true) }
  }
  return h
}
it.each([false, true])('定位窗口替换时保留主窗口的相交段，期间重连 %s', async (reconnect) => {
  const { center, read } = separateWindows()
  center.subscribe()
  await until(() => !!read().confirmed)
  await read().loadMembers('10')
  await read().locate('2', '2')
  expect(read().records.map((r) => r.recordId)).toEqual(['2', '10', '200'])
  if (reconnect) {
    center.online('reconnecting')
    center.subscribe()
    await until(() => !!read().confirmed && !read().members.get('10')?.loading)
  }
  await read().locate('4', '4')
  expect(read().records.map((r) => r.recordId)).toEqual(['4', '10', '200'])
  expect(read().members.get('10')?.records[0]?.recordId).toBe('10')
  expect(read().members.has('2')).toBe(false)
})
it.each([false, true])('已离开的定位窗口收到迟到成员页，失败 %s', async (fail) => {
  const { center, read } = separateWindows()
  center.subscribe()
  await until(() => !!read().confirmed)
  const original = center.intercept
  const blocker = gate()
  center.intercept = async (url, value) => {
    if (url.pathname.endsWith('/segments/2/records')) {
      await blocker.wait
      if (fail) throw new ApiError('internal')
    }
    return original(url, value)
  }
  const first = read().locate('2', '2')
  await until(() => !!read().members.get('2')?.loading)
  await read().locate('4', '4')
  blocker.release()
  await first
  expect(read().members.has('2')).toBe(false)
  expect(read().members.get('4')?.records[0]?.recordId).toBe('4')
})

it('跳回同一定位段后，之前的成员页失败不能污染新窗口', async () => {
  const { center, read } = separateWindows()
  center.subscribe()
  await until(() => !!read().confirmed)
  const original = center.intercept
  const blocker = gate()
  let first = true
  center.intercept = async (url, value) => {
    if (first && url.pathname.endsWith('/segments/2/records')) {
      first = false
      await blocker.wait
      throw new ApiError('internal')
    }
    return original(url, value)
  }
  const old = read().locate('2', '2')
  await until(() => !!read().members.get('2')?.loading)
  try {
    await read().locate('4', '4')
    await read().locate('2', '2')
    expect(read().members.get('2')?.records[0]?.recordId).toBe('2')
  } finally {
    blocker.release()
  }
  await old
  expect(read().members.get('2')?.error).toBeUndefined()
  expect(read().members.get('2')?.loading).toBe(false)
})
