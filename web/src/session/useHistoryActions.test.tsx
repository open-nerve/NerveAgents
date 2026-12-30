import { useSyncExternalStore } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ApprovalRow, CenterToWebV2, CommandState, Session } from '@nerveagents/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '../../test/server.js'
import { api, ApiError } from '../api/client.js'
import type { LiveSocket, LiveStatus } from '../api/ws.js'
import { expectApproval, historyInput, identityInput } from './history-cases.js'
import { History, type HistoryView } from './history.js'
import { useActions } from './useActions.js'

afterEach(() => vi.restoreAllMocks())

const { cards, draft } = structuredClone(historyInput)
const { at, turnId } = cards[0]!
const active: Session = {
  id: 's',
  projectId: 'p',
  agent: 'codex',
  title: null,
  chosenOptions: { mode: 'ask' },
  options: null,
  createdAt: at,
  updatedAt: at,
  currentTurn: { id: turnId, index: 1, status: 'awaiting_approval', startedAt: at, endedAt: null },
}
function rows(revision = '13', command?: string): ApprovalRow[] {
  return cards.map(({ id, ...rest }) => ({
    ...rest,
    revision,
    segmentId: '10',
    recordId: String(id),
    ...(command && id === 109 && { answerCommandId: command }),
  }))
}
type Target = Pick<
  HistoryView,
  | 'epoch'
  | 'generation'
  | 'pending'
  | 'pendingRevision'
  | 'pendingPreview'
  | 'pendingRead'
  | 'pendingIssued'
  | 'currentPendingIssued'
  | 'cards'
  | 'subscribed'
  | 'mismatch'
>
function view(records = rows()): Target {
  return {
    generation: 1,
    epoch: 'old',
    subscribed: true,
    mismatch: false,
    pending: records.filter((row) => row.body.state.status === 'pending'),
    pendingPreview: new Map(),
    pendingRevision: records.at(-1)!.revision,
    cards: new Map(records.map((row) => [row.body.approvalId, row])),
    pendingRead: 1,
    pendingIssued: 1,
    currentPendingIssued() {
      return this.pendingIssued
    },
  }
}
function response(commandId = 'claim', claimedRevision = '14') {
  return { view: 2, epoch: 'old', commandId, claimedRevision }
}
function pause<T>() {
  let finish!: (value: T) => void
  const wait = new Promise<T>((resolve) => {
    finish = resolve
  })
  return { finish, wait }
}

function page(session = active, history = view()) {
  const statuses = new Set<() => void>()
  const listeners = new Set<(event: CenterToWebV2) => void>()
  let status: LiveStatus = 'online'
  const change = (next: LiveStatus) => {
    status = next
    for (const fn of statuses) fn()
  }
  const socket: LiveSocket = {
    getStatus: () => status,
    start: () => () => {},
    subscribe: () => () => {},
    mismatch: vi.fn(() => change('mismatch')),
    onStatus(fn) {
      statuses.add(fn)
      return () => statuses.delete(fn)
    },
    listen(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const refresh = vi.fn(async () => {})
  const applyOptions = vi.fn(() => true)
  const initialProps = { session, history }
  const hook = renderHook(
    (props: typeof initialProps) =>
      useActions({
        ...props,
        refresh,
        applyOptions,
        socket,
        online: socket.getStatus() === 'online',
      }),
    { initialProps },
  )
  const actions = () => hook.result.current
  const update = (history: Target, session = initialProps.session) =>
    hook.rerender({ history, session })
  const answer = (id = 'target', option = 'yes') => act(async () => actions().answer(id, option))
  const command = (
    result: CommandState['status'],
    id = 'claim',
    kind: CommandState['kind'] = 'answer_approval',
  ) =>
    act(() => {
      for (const fn of listeners)
        fn({
          type: 'command',
          command: { id, status: result, sessionId: 's', kind },
        })
    })
  return {
    socket,
    refresh,
    applyOptions,
    actions,
    update,
    answer,
    command,
    change: (s: LiveStatus) => act(() => change(s)),
  }
}

it('四种操作显式选择同一视图和数据代号，审批的请求有幂等键但断网不重发', async () => {
  const posted: { route: string; body: unknown; key: string | null }[] = []
  server.use(
    http.post('*/api/sessions/s/*', async ({ request }) => {
      const url = new URL(request.url)
      posted.push({
        route: url.pathname.slice('/api/sessions/s/'.length) + url.search,
        body: await request.json(),
        key: request.headers.get('Idempotency-Key'),
      })
      if (url.pathname.endsWith('/answer')) return HttpResponse.error()
      if (url.pathname.endsWith('/options'))
        return HttpResponse.json({ ...active, currentTurn: null, chosenOptions: { mode: 'read' } })
      return HttpResponse.json({ commandId: 'test', turnId })
    }),
  )
  const h = page()
  await h.answer()
  await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  act(() => h.actions().cancel())
  await waitFor(() => expect(posted).toHaveLength(2))
  const idle = page({ ...active, currentTurn: null })
  act(() => idle.actions().choose('mode', 'read'))
  await waitFor(() => expect(idle.applyOptions).toHaveBeenCalledOnce())
  act(() => idle.actions().setDraft(draft))
  act(() => idle.actions().send())
  await waitFor(() => expect(idle.actions().draft).toBe(''))
  const version = { view: 2, epoch: 'old' }
  expect(posted.map(({ route, body }) => [route, body])).toEqual([
    ['approvals/target/answer?view=2', { ...version, optionId: 'yes', expectedTurnId: turnId }],
    ['cancel?view=2', { ...version, expectedTurnId: turnId }],
    ['options?view=2', { ...version, option: 'mode', value: 'read' }],
    ['prompt?view=2', { ...version, text: draft, expectedOptions: { mode: 'ask' } }],
  ])
  expect(posted.every((row) => row.key)).toBe(true)
  expect(new Set(posted.map((row) => row.key)).size).toBe(4)
})

it('已核实的第二张待办可直接答复，不能越过当前回合、归属、选项、占用或版本限制', async () => {
  const post = vi.spyOn(api, 'request').mockResolvedValue(response())
  const h = page()
  await h.answer('earlier')
  await h.answer('target', 'bad')
  await h.answer('missing')
  h.update({ ...view(), pendingRevision: undefined })
  await h.answer()
  h.update({ ...view(), pending: [] })
  await h.answer()
  h.update(view(), { ...active, currentTurn: { ...active.currentTurn!, id: 'new' } })
  await h.answer()
  h.update(view(rows('14', 'another')))
  expect(h.actions().waiting.has('target')).toBe(true)
  expect(h.actions().canAnswer('target')).toBe(false)
  expect(h.actions().canAnswer('first')).toBe(true)
  await h.answer()
  h.update({ ...view(), subscribed: false })
  await h.answer()
  h.update({ ...view(), mismatch: true })
  await h.answer()
  h.update(view())
  expect(post).not.toHaveBeenCalled()
  await h.answer()
  await h.answer()
  expect(post).toHaveBeenCalledExactlyOnceWith(
    'POST',
    '/sessions/s/approvals/target/answer?view=2',
    { view: 2, epoch: 'old', expectedTurnId: 't', optionId: 'yes' },
    expect.objectContaining({ idempotent: true, retry: false }),
  )
})

it.each(['答复先到', '释放先到'])('%s时只接受同指令的未送达和晚于占用的空闲卡', async (order) => {
  const gate = pause<ReturnType<typeof response>>()
  const post = vi.spyOn(api, 'request').mockReturnValue(gate.wait)
  const h = page()
  await h.answer()
  h.command('undelivered', 'another')
  const free = view(rows('9007199254740993'))
  if (order === '释放先到') h.update(free)
  await act(async () => gate.finish(response('claim', '9007199254740992')))
  if (order === '答复先到') h.update(free)
  await h.answer()
  expect(post).toHaveBeenCalledTimes(1)
  expect(h.actions().waiting.has('target')).toBe(true)
  h.command('undelivered')
  expect(h.actions().waiting.has('target')).toBe(false)
  expect(h.actions().canAnswer('target')).toBe(true)
  expect(h.actions().failures[0]?.approval).toMatchObject({ id: '109', approvalId: 'target' })
})
it('指令结果可先于答复，旧空闲、他人占用与迟到的旧指令均不能释放新占用', async () => {
  const gate = pause<ReturnType<typeof response>>()
  const post = vi
    .spyOn(api, 'request')
    .mockReturnValueOnce(gate.wait)
    .mockResolvedValue(response('second', '18'))
  const h = page()
  await h.answer()
  h.command('undelivered')
  await act(async () => gate.finish(response()))
  for (const state of [view(rows('13')), view(rows('14')), view(rows('16', 'another'))]) {
    h.update({ ...state, pendingRevision: '17' })
    expect(h.actions().canAnswer('target')).toBe(false)
    await h.answer()
  }
  h.update(view(rows('17')))
  await h.answer('target', 'no')
  expect(post).toHaveBeenCalledTimes(2)
  h.command('undelivered', 'claim')
  h.update(view(rows('19')))
  expect(h.actions().waiting.has('target')).toBe(true)
  h.command('done', 'second')
  expect(h.actions().canAnswer('target')).toBe(false)
  const terminal = rows('20')
  terminal[2]!.body = { ...terminal[2]!.body, state: { status: 'answered', optionId: 'no' } }
  h.update(view(terminal))
  expect(h.actions().waiting.size).toBe(0)
  expect(h.actions().canAnswer('target')).toBe(false)
  expect(h.actions().canAnswer('first')).toBe(true)
})

it.each(['空闲', '尚占用', '重读失败'])('答复丢失主动读取，%s时按最新确认处理', async (state) => {
  const post = vi.spyOn(api, 'request').mockRejectedValue(new ApiError('command_result_unknown'))
  const gate = pause<void>()
  const h = page(active, { ...view(), pendingIssued: 2 })
  h.refresh.mockReturnValueOnce(gate.wait)
  await h.answer()
  expect(h.refresh).toHaveBeenCalledTimes(1)
  h.update({ ...view(), pendingRead: 2, pendingIssued: 2 })
  await h.answer()
  expect(post).toHaveBeenCalledTimes(1)
  const checked = {
    ...view(rows('14', state === '尚占用' ? 'another' : undefined)),
    pendingRead: 3,
    pendingIssued: 3,
  }
  h.update(
    state === '重读失败'
      ? { ...view(), pendingRevision: undefined, pendingRead: 2, pendingIssued: 3 }
      : checked,
  )
  await act(async () => gate.finish())
  expect(h.actions().canAnswer('target')).toBe(state === '空闲')
  expect(post).toHaveBeenCalledTimes(1)
  h.update({ ...view(rows('15')), pendingRead: 4, pendingIssued: 4 })
  expect(h.actions().canAnswer('target')).toBe(true)
})

it.each(['换代', '同代重连', '修订倒退'])(
  '%s后同编号旧答复和旧点击均不可影响新待办',
  async (scenario) => {
    const gate = pause<ReturnType<typeof response>>()
    const post = vi
      .spyOn(api, 'request')
      .mockReturnValueOnce(gate.wait)
      .mockResolvedValue(response('new', '16'))
    const h = page()
    act(() => h.actions().setDraft(identityInput.draft))
    const oldAnswer = h.actions().answer
    await h.answer()
    const oldSignal = post.mock.calls[0]![3]!.signal!
    if (scenario === '同代重连') {
      h.change('reconnecting')
      h.change('online')
    }
    const next = { ...view(rows(scenario === '修订倒退' ? '7' : '13')), generation: 2 }
    h.update({ ...next, epoch: scenario === '换代' ? 'new' : 'old', pendingRevision: undefined })
    await h.answer()
    expect(oldSignal.aborted).toBe(true)
    h.update({ ...next, epoch: scenario === '换代' ? 'new' : 'old' })
    act(() => oldAnswer('target', 'no'))
    expect(post).toHaveBeenCalledTimes(1)
    expect(h.actions().canAnswer('target')).toBe(true)
    await act(async () => gate.finish(response('obsolete', '14')))
    h.command('undelivered', 'obsolete')
    expect(h.actions().failures).toEqual([])
    expect(h.actions().canAnswer('target')).toBe(true)
    expect(h.actions().draft).toBe('未发送')
    expect(h.socket.mismatch).not.toHaveBeenCalled()
  },
)

it.each([
  { commandId: 'c' },
  response('claim', '0'),
  response('claim', '13'),
  { ...response(), epoch: 'wrong' },
])('拒绝不完整或过期答复 %j', async (reply) => {
  const post = vi.spyOn(api, 'request').mockResolvedValue(reply)
  const h = page()
  act(() => h.actions().setDraft(draft))
  await h.answer()
  expect(h.socket.mismatch).toHaveBeenCalledOnce()
  await h.answer()
  expect(post).toHaveBeenCalledTimes(1)
  expect(h.actions().draft).toBe(draft)
})

// 仅替换网络，实际历史读取、定位、两个独立订阅和两次答复都走网页实现。
// 验证返回原入口使用的卡号。真实焦点和滚动由浏览器测试覆盖。
it('V04 · 双页相反选择、合并通知、终态先到和旧段迟到', async () => {
  let revision = '13'
  const { answers, undelivered, delivery } = structuredClone(historyInput)
  const occupied: string[] = [],
    busy: boolean[] = [],
    queued: string[] = [],
    replies: [string, boolean][] = []
  const backwards = delivery.map((tab) => ({ tab, ...pause<void>() }))
  const stale = pause<void>()
  let held = 0,
    attempts = 0
  const header = () => ({ view: 2, epoch: 'old', revision }) as const
  const slice = (records: { recordId: string }[], hasAfter = false) => ({
    records,
    page: {
      first: records[0]?.recordId,
      last: records.at(-1)?.recordId,
      hasBefore: false,
      hasAfter,
    },
  })
  vi.spyOn(api, 'request').mockImplementation(async (method, path, body) => {
    const url = new URL(path, 'https://example.test')
    if (method === 'POST') {
      const { optionId } = body as { optionId: string }
      if (revision === '13') return response('lost', '14')
      const tab = answers.find((entry) => entry.optionId === optionId)!.tab
      const accepted = ++attempts === 1
      if (accepted) queued.push([tab, url.pathname.split('/').at(-2), optionId].join(':'))
      await backwards.find((r) => r.tab === tab)!.wait
      replies.push([tab, accepted])
      if (!accepted) throw new ApiError('approval_not_pending', 409)
      return response('winner', '16')
    }
    const target = rows(
      revision,
      revision === '14' ? 'lost' : revision === '16' ? 'winner' : undefined,
    )
    const ended = revision === '17'
    if (ended)
      target[2]!.body = { ...target[2]!.body, state: { status: 'answered', optionId: 'yes' } }
    const segment = {
      kind: 'segment',
      recordId: '10',
      revision,
      at,
      turnId,
      body: {
        lastRecordId: '109',
        closedBy: '301',
        calls: 1,
        running: 0,
        queued: 0,
        succeeded: 1,
        failed: 0,
        cancelled: 0,
        unknown: 0,
        approvals: 3,
        pending: ended ? 1 : 2,
        approved: ended ? 1 : 0,
        refused: 1,
        answered: 0,
        expired: 0,
      },
    }
    const version = header()
    if (url.pathname.endsWith('/pending')) {
      if (!url.searchParams.has('after')) return { ...version, ...slice([target[1]!], !ended) }
      if (revision === '16') {
        held++
        await stale.wait
      }
      return { ...version, ...slice([target[2]!]) }
    }
    if (url.pathname.endsWith('/segments/10/records')) {
      if (revision === '16') {
        held++
        await stale.wait
      }
      const first = {
        kind: 'tool_call',
        recordId: '10',
        revision: version.revision,
        segmentId: '10',
        turnId,
        at,
        body: {
          callKey: 'tool',
          approvals: [],
          availability: 'unsupported',
          summary: {
            action: 'other',
            status: 'succeeded',
            runtime: 'unknown',
            history: 'unsupported',
          },
        },
      }
      return { ...version, ...slice([first, ...target]), segment }
    }
    if (url.pathname.endsWith('/records'))
      return { ...version, ...slice([segment]), segments: [], turns: [] }
    if (url.pathname.endsWith('/changes'))
      return {
        ...version,
        upper: revision,
        changes: revision === url.searchParams.get('after') ? [] : [segment],
      }
    return active
  })

  function tab() {
    let status: LiveStatus = 'online'
    const observers = new Set<() => void>()
    const listeners = new Set<(e: CenterToWebV2) => void>()
    const socket: LiveSocket = {
      start: () => () => {},
      subscribe: () => () => {},
      getStatus: () => status,
      onStatus(fn) {
        observers.add(fn)
        return () => observers.delete(fn)
      },
      listen(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }
    const reader = new History('s', socket)
    const hook = renderHook(() => {
      const history = useSyncExternalStore(reader.connect, reader.snapshot)
      const actions = useActions({
        history,
        session: history.session ?? active,
        socket,
        online: history.subscribed,
        refresh: history.refresh,
        applyOptions: history.applyOptions,
      })
      return { history, actions }
    })
    const read = () => hook.result.current
    const emit = (message: CenterToWebV2) => {
      for (const fn of listeners) fn(message)
    }
    return {
      read,
      emit,
      connect() {
        status = 'online'
        emit({ type: 'subscribed', session: active, ...header() })
      },
      stop() {
        status = 'reconnecting'
        for (const fn of observers) fn()
      },
    }
  }
  const tabs = [tab(), tab()]
  const a = tabs[0]!
  const ids = () => a.read().history.pending.map((card) => card.body.approvalId)
  const member = () =>
    a
      .read()
      .history.members.get('10')!
      .records.find((row) => row.kind === 'approval' && row.body.approvalId === 'target')
  const blocked = () => !a.read().actions.canAnswer('target')
  const announce = async (next: string) => {
    revision = next
    await act(async () => {
      for (const t of tabs) t.emit({ type: 'timeline_changed', sessionId: 's', ...header() })
    })
    occupied.push(a.read().history.records[0]!.revision)
  }
  await act(async () => {
    for (const t of tabs) t.connect()
  })
  const outside = ids(),
    row = a.read().history.pending[1]!
  await act(() => a.read().history.locate(row.recordId, row.segmentId))
  const located = member()!.recordId
  const returned = a.read().history.pending.find((r) => r.recordId === located)!.body.approvalId
  await act(async () => a.read().actions.answer(undelivered.approvalId, undelivered.optionId))
  act(() => a.stop())
  busy.push(blocked())
  revision = '14'
  await act(async () => a.connect())
  occupied.push(a.read().history.records[0]!.revision)
  busy.push(blocked())
  await announce('15')
  busy.push(blocked())
  const retryEnabled = !blocked()
  await act(async () =>
    answers.forEach((r, i) => tabs[i]!.read().actions.answer(r.approvalId, r.optionId)),
  )
  busy.push(blocked())
  act(() =>
    a.emit({
      type: 'command',
      command: { id: 'winner', kind: 'answer_approval', status: 'done', sessionId: 's' },
    }),
  )
  const earlyDoneBlocked = blocked()
  busy.push(earlyDoneBlocked)
  const pendingBeforeResult = a.read().history.cards.get('target')!.body.state.status
  await announce('16')
  const incomplete = ids()
  expect(held).toBeGreaterThanOrEqual(3)
  await announce('17')
  await act(async () => stale.finish())
  for (const reply of backwards) await act(async () => reply.finish())
  const original = member()
  if (original?.kind !== 'approval') throw Error('原卡缺失')
  const effective = [...a.read().history.cards].flatMap(([id, r]) =>
    r.body.state.status === 'answered' && r.revision === '17' && id !== 'earlier'
      ? [id + ':' + r.body.state.optionId]
      : [],
  )
  expectApproval({
    outside,
    located,
    returned,
    occupied,
    incomplete,
    pendingBeforeResult,
    busy,
    retryEnabled,
    earlyDoneBlocked,
    queued,
    replies,
    effective,
    pending: ids(),
    original: original.body.state.optionId!,
  })
  for (const t of tabs) {
    expect(t.read().actions.canAnswer('first')).toBe(true)
    expect(t.read().actions.canAnswer('target')).toBe(false)
    // 选择相反的另一页仍需知道其答复未生效。
    expect(t.read().actions.error?.code).toBe(t === a ? undefined : 'approval_not_pending')
  }
})

it('更换连接后，即使状态显示在线，也要等新订阅核对才能提交', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValue(response())
  const h = page()
  h.change('reconnecting')
  h.change('online')
  h.update(view())
  await h.answer()
  expect(request).not.toHaveBeenCalled()
  h.update({ ...view(), generation: 2 })
  await h.answer()
  expect(request).toHaveBeenCalledOnce()
})

it('待办已重读时，变化页仍在等待不能阻碍审批', async () => {
  vi.spyOn(api, 'request').mockRejectedValue(new ApiError('command_result_unknown'))
  const h = page()
  const changes = pause<void>()
  h.refresh.mockReturnValue(changes.wait)
  await h.answer()
  h.update({ ...view(), pendingRead: 2, pendingIssued: 2 })
  expect(h.actions().canAnswer('target')).toBe(true)
  await act(async () => changes.finish())
})

it('丢弃换代前仍在请求的发送结果和选项，草稿不受迟到的答复影响', async () => {
  const first = pause<unknown>(),
    second = pause<unknown>()
  const request = vi
    .spyOn(api, 'request')
    .mockReturnValueOnce(first.wait)
    .mockReturnValueOnce(second.wait)
  const idle = { ...active, currentTurn: null }
  const h = page(idle)
  act(() => h.actions().setDraft(draft))
  act(() => h.actions().send())
  expect(h.actions().sending).toBe(true)
  h.update({ ...view(), generation: 2 }, idle)
  expect(h.actions().sending).toBe(false)
  act(() => h.actions().choose('mode', 'read'))
  expect(h.actions().changing).toBe('mode')
  await act(async () => first.finish({ turnId: 'late', commandId: 'old' }))
  expect(h.actions().changing).toBe('mode')
  expect(h.actions().draft).toBe(draft)
  h.update({ ...view(), generation: 3 }, idle)
  await act(async () => second.finish({ ...idle, chosenOptions: { mode: 'read' } }))
  expect(h.applyOptions).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(2)
  expect(h.actions().draft).toBe(draft)
  expect(h.actions().error).toBeUndefined()
})

it('重复选项编号即使对应按钮仍在旧界面中也不能提交', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValue(response())
  const list = rows()
  const original = list[2]!.body
  list[2]!.body = {
    ...original,
    options: [...original.options, { ...original.options[0]!, kind: 'reject_once' }],
  }
  const h = page(active, view(list))
  await h.answer()
  expect(request).not.toHaveBeenCalled()
})

it('断线时原请求仍在路上，后写的草稿和待核对的原文都不丢失', async () => {
  const gate = pause<unknown>()
  const sent = vi.spyOn(api, 'request').mockReturnValue(gate.wait)
  const h = page({ ...active, currentTurn: null })
  act(() => h.actions().setDraft(draft))
  act(() => h.actions().send())
  act(() => h.actions().setDraft('下一条'))
  h.change('reconnecting')
  h.change('online')
  h.update({ ...view(), generation: 2 })
  await act(async () => gate.finish({ turnId, commandId: 'late' }))
  expect(h.actions().draft).toBe('下一条')
  expect(h.actions().failures).toMatchObject([{ text: draft, status: 'unknown' }])
  expect(h.actions().failures[0]!.retry).toBeUndefined()
  expect(sent).toHaveBeenCalledOnce()
  act(() => h.actions().failures[0]!.dismiss!())
  expect(h.actions().failures).toEqual([])
})

it('明确未送达的原文在换库后只供核对，旧重发入口失效', async () => {
  const request = vi.spyOn(api, 'request').mockResolvedValue({ turnId, commandId: 'first' })
  const h = page({ ...active, currentTurn: null })
  act(() => h.actions().setDraft(draft))
  await act(async () => h.actions().send())
  h.command('undelivered', 'first', 'prompt')
  const retry = h.actions().failures[0]!.retry!
  h.update({ ...view(), generation: 2, epoch: 'new' })
  expect(h.actions().failures).toMatchObject([{ text: draft, status: 'undelivered' }])
  expect(h.actions().failures[0]!.retry).toBeUndefined()
  act(() => retry())
  expect(request).toHaveBeenCalledOnce()
})
