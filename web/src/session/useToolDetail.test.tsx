import { AccountContext } from '../app/live.js'
import { useHistorySession } from './useHistorySession.js'
import { useActions } from './useActions.js'
import type { ReactNode } from 'react'
import { expectIdentity, expectReopened } from './history-cases.js'
import { act, renderHook } from '@testing-library/react'
import { it, expect, vi } from 'vitest'
import type {
  Machine,
  ToolRow,
  Session,
  ToolDetail,
  ToolDetailResponse,
} from '@nerveagents/protocol'
import { api } from '../api/client.js'
import type { LiveEvent, LiveSocket } from '../api/ws.js'
import { identityInput } from './history-cases.js'
import { useToolDetail, type DetailContext } from './useToolDetail.js'

const at = '2026-12-30T12:00:00.000Z'
const session: Session = {
  id: 's',
  projectId: 'project',
  agent: 'codex',
  createdAt: at,
  updatedAt: at,
  title: 'test',
  options: null,
  chosenOptions: {},
  currentTurn: { id: 't', index: 1, status: 'running', startedAt: at, endedAt: null },
}
const online: Machine = {
  id: 'm',
  status: 'online',
  name: 'Work',
  os: null,
  edgeVersion: null,
  lastSeenAt: at,
  agents: [],
  toolReaders: [{ kind: 'command', runtime: 'input_output', history: 'input_output' }],
}
function row(
  status: 'running' | 'succeeded' = 'running',
  key = 'A',
  id = '10',
  revision = '8',
): ToolRow {
  return {
    kind: 'tool_call',
    turnId: 't',
    at,
    recordId: id,
    segmentId: '10',
    revision,
    body: {
      availability: 'available',
      reader: 'command',
      summary: { action: 'run_command', status, runtime: 'input_output', history: 'input_output' },
      approvals: [],
      callKey: key,
    },
  }
}
function view(rows = [row()], epoch = 'old', generation = 1): DetailContext {
  const revision = rows[0]!.revision
  return {
    session,
    epoch,
    generation,
    confirmed: revision,
    subscribed: true,
    mismatch: false,
    removed: false,
    error: undefined,
    records: [
      {
        kind: 'segment',
        recordId: '10',
        revision,
        at,
        turnId: 't',
        body: {
          calls: rows.length,
          running: 1,
          queued: 0,
          succeeded: 0,
          failed: 0,
          cancelled: 0,
          unknown: 0,
          approvals: 0,
          pending: 0,
          approved: 0,
          refused: 0,
          expired: 0,
          answered: 0,
          lastRecordId: rows.at(-1)!.recordId,
        },
      },
    ],
    members: new Map([
      [
        '10',
        {
          records: rows,
          revision,
          loading: false,
          error: undefined,
          hasBefore: false,
          hasAfter: false,
        },
      ],
    ]),
  }
}
function response(
  text: string,
  source: ToolDetail['source'] = 'runtime',
  callKey = 'A',
): ToolDetailResponse {
  return {
    view: 2,
    epoch: 'old',
    sessionId: 's',
    callKey,
    ok: true,
    detail: {
      source,
      capturedAt: at,
      nativeCoverage: 'unknown',
      truncated: false,
      blocks: [{ kind: 'output', state: 'present', text }],
    },
  }
}
function setup(rows = [row()]) {
  const requests: {
    signal: AbortSignal
    answer: (body: unknown) => void
    reject: (e: unknown) => void
  }[] = []
  const mock = vi
    .spyOn(api, 'request')
    .mockImplementation(
      (_verb, _path, _body, opts) =>
        new Promise((answer, reject) => requests.push({ signal: opts!.signal!, answer, reject })),
    )
  const listeners = new Set<(event: LiveEvent) => void>()
  const status = new Set<() => void>()
  let connected = true
  const socket: LiveSocket = {
    getStatus: () => (connected ? 'online' : 'reconnecting'),
    start: () => () => {},
    subscribe: () => () => {},
    listen(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    onStatus(fn) {
      status.add(fn)
      return () => status.delete(fn)
    },
  }
  const props = { data: view(rows), machine: online, ready: true, socket }
  const { result, rerender, unmount } = renderHook(
    ({ data, machine, ready, socket }) => useToolDetail(data, machine, ready, socket),
    { initialProps: props },
  )
  return {
    mock,
    requests,
    read: () => result.current,
    open: (r: ToolRow = rows[0]!) => act(() => result.current.open(r)),
    refresh: () => act(() => result.current.refresh()),
    close: () => act(() => result.current.close()),
    unmount,
    show: (data: DetailContext, machine: Machine = online, ready = true) =>
      rerender({ ...props, data, machine, ready }),
    send: (event: LiveEvent) => act(() => listeners.forEach((fn) => fn(event))),
    disconnect: () =>
      act(() => {
        connected = false
        status.forEach((fn) => fn())
      }),
    resolve: async (n: number, body: unknown) =>
      act(async () => {
        requests[n]!.answer(body)
      }),
    reject: async (n: number, error: unknown) =>
      act(async () => {
        requests[n]!.reject(error)
      }),
  }
}

it('只在点击时读一次，运行快照在结束后单独标记，主动查看结果前清掉旧内容', async () => {
  const h = setup()
  expect(h.requests).toHaveLength(0)
  h.open()
  expect(h.mock).toHaveBeenCalledWith(
    'POST',
    '/sessions/s/tools/A/detail',
    { view: 2, epoch: 'old' },
    { signal: expect.any(AbortSignal), retry: false },
  )
  const counts = [h.requests.length]
  await h.resolve(0, response('first'))
  expect(h.read().pane?.detail?.blocks[0]?.text).toBe('first')
  h.refresh()
  counts.push(h.requests.length)
  await h.resolve(1, response('second'))
  h.show(view([row('succeeded', 'A', '10', '9')]))
  counts.push(h.requests.length)
  expect(h.read().pane).toMatchObject({ finished: true, detail: { source: 'runtime' } })
  h.refresh()
  counts.push(h.requests.length)
  expect(h.read().pane?.detail).toBeUndefined()
  await h.resolve(2, {
    view: 2,
    epoch: 'old',
    sessionId: 's',
    callKey: 'A',
    ok: false,
    reason: 'not_found',
  })
  expect(h.read().pane?.reason).toBe('not_found')
  expect(h.read().pane?.detail).toBeUndefined()
  expect(counts).toEqual([1, 2, 2, 3])
})
it('旧行、刷新、关闭后的迟到响应都不能覆盖当前选择', async () => {
  const b = row('running', 'B', '11')
  const h = setup([row(), b])
  h.open()
  h.open(b)
  h.refresh()
  expect(h.requests.map((r) => r.signal.aborted)).toEqual([true, true, false])
  await h.resolve(2, response('new', 'runtime', 'B'))
  await h.resolve(0, response('other'))
  await h.resolve(1, response('late', 'runtime', 'B'))
  expect(h.read().pane?.detail?.blocks[0]?.text).toBe('new')
  h.refresh()
  h.close()
  expect(h.requests[3]?.signal.aborted).toBe(true)
  await h.resolve(3, response('later', 'runtime', 'B'))
  expect(h.read().pane).toBeUndefined()
})
it('已结束的调用绝不接纳迟到的运行片段，查看结果走原生历史', async () => {
  const h = setup()
  h.open()
  h.show(view([row('succeeded', 'A', '10', '9')]))
  expect(h.requests[0]!.signal.aborted).toBe(true)
  await h.resolve(0, response('late'))
  expect(h.read().pane).toMatchObject({ finished: true })
  expect(h.read().pane?.detail).toBeUndefined()
  h.refresh()
  await h.resolve(1, response('late'))
  expect(h.read().pane?.detail).toBeUndefined()
  h.refresh()
  await h.resolve(2, response('result', 'history'))
  expect(h.read().pane?.detail?.source).toBe('history')
})

it.each([false, true])('F02 已显示和刷新期间都应撤掉冲突行，刷新中 %s', async (refresh) => {
  const h = setup()
  h.open()
  await h.resolve(0, response('old'))
  expect(h.read().pane?.detail).toBeDefined()
  if (refresh) h.refresh()
  const conflict = [row('succeeded', 'A', '10', '9'), row('succeeded', 'B', '11', '9')]
  for (const r of conflict) r.body.availability = 'ambiguous'
  h.show(view(conflict))
  expect(h.read().pane?.detail).toBeUndefined()
  if (refresh) {
    expect(h.requests[1]?.signal.aborted).toBe(true)
    await h.resolve(1, response('late'))
  }
  for (const r of conflict) {
    expect(h.read().reason(r)).toBe('ambiguous')
    h.open(r)
  }
  expect(h.read().pane?.detail).toBeUndefined()
  expect(h.requests.length).toBe(refresh ? 2 : 1)
})

it.each(['old', 'new'] as const)('换代或原代重开，核对后也不接收旧连接响应 %s', async (epoch) => {
  const h = setup()
  h.open()
  const id = epoch === 'new' ? identityInput.after : identityInput.before
  const current = row('running', id.call, id.id, id.revision)
  const fresh = view([current], epoch, 2)
  h.show({ ...fresh, subscribed: false })
  expect(h.read().reason(current)).toBeDefined()
  h.show(fresh)
  expect(h.read().reason(current)).toBeUndefined()
  expect(h.requests[0]!.signal.aborted).toBe(true)
  await h.resolve(0, response('previous'))
  expect(h.read().pane).toBeUndefined()
  expect(h.requests).toHaveLength(1)
})

it.each([
  '换线',
  '登录',
  '移除',
  '删除',
  '终止',
  '离开',
  '离线',
  '离线同时失去原始记录定位',
  '失去能力',
  '能力短暂撤回',
  '更新中出现冲突',
])('失效时清正文和在途读取 %s', async (kind) => {
  const h = setup()
  h.open()
  await h.resolve(0, response('visible'))
  expect(h.read().pane?.detail).toBeDefined()
  const clear = () => {
    switch (kind) {
      case '换线':
        h.disconnect()
        break
      case '登录':
        h.show(view([row()], 'old', 2))
        break
      case '移除':
        h.send({ type: 'machine_removed', machineId: 'm' })
        break
      case '删除':
        h.send({ type: 'session_removed', sessionId: 's' })
        break
      case '终止':
        h.show({ ...view(), removed: true })
        break
      case '离开':
        act(() => {
          window.dispatchEvent(new Event('pagehide'))
        })
        break
      case '离线':
        h.show(view(), { ...online, status: 'offline' })
        break
      case '离线同时失去原始记录定位': {
        const ended = row('succeeded', 'A', '10', '9')
        ended.body.availability = 'unavailable'
        h.show(view([ended]), { ...online, status: 'offline' })
        break
      }
      case '失去能力':
        h.show(view(), { ...online, toolReaders: [] })
        break
      case '能力短暂撤回':
        h.send({ type: 'machine', machine: { ...online, toolReaders: [] } })
        h.send({ type: 'machine', machine: online })
        break
      case '更新中出现冲突': {
        const r = row()
        r.body.availability = 'ambiguous'
        h.show(view([r]))
        break
      }
    }
  }
  clear()
  expect(h.read().pane?.detail).toBeUndefined()
  if (kind === '换线') return
  const next = row()
  h.show(view([next], 'old', 3))
  h.open(next)
  expect(h.requests).toHaveLength(2)
  clear()
  expect(h.requests[1]!.signal.aborted).toBe(true)
  await h.resolve(1, response('late'))
  expect(h.read().pane?.detail).toBeUndefined()
})
it('关闭页面后未完成的读取被取消', () => {
  const h = setup()
  h.open()
  h.unmount()
  expect(h.requests[0]?.signal.aborted).toBe(true)
})

it.each([
  { callKey: 'B' },
  { sessionId: 'other' },
  { epoch: 'later' },
  { view: 1 },
  { ok: 'yes' },
  { detail: undefined },
  { detail: { blocks: [] } },
  { detail: { ...response('x').detail, blocks: [{ kind: 'output', state: 'present', text: {} }] } },
  { detail: { ...response('x').detail, source: 'origin' } },
  { reason: 'busy' },
  { ok: false, reason: 'rogue' },
])('应答身份或结构不符时不显示内容 %#', async (patch) => {
  const h = setup()
  h.open()
  await h.resolve(0, { ...response('marker'), ...patch })
  expect(h.read().pane?.detail).toBeUndefined()
  expect(h.read().pane?.reason).toBeDefined()
})

it('超时后只允许手动重查，不将运行失败当作指令失败', async () => {
  const h = setup()
  h.open()
  await h.reject(0, new DOMException('never disclose', 'TimeoutError'))
  expect(h.read().pane?.reason).toBe('timeout')
  expect(h.requests).toHaveLength(1)
  h.refresh()
  await h.reject(1, new Error('never disclose'))
  expect(h.read().pane?.reason).toBe('unavailable')
  expect(JSON.stringify(h.read().pane)).not.toContain('never disclose')
})
it('只有概览、尚未同步和机器读取能力未就绪都不会发请求，真正读取失败后能手动重试', async () => {
  const h = setup()
  const r = row('succeeded')
  const current = view([r])
  const invalid = row('succeeded', 'invalid/key')
  h.show(view([invalid]))
  expect(h.read().reason(invalid)).toBe('overview_only')
  h.open(invalid)
  for (const [availability, reason] of [
    ['unavailable', 'overview_only'],
    ['pending', 'syncing'],
    ['unsupported', 'unsupported'],
    ['ambiguous', 'ambiguous'],
    ['deleted', 'deleted'],
  ] as const) {
    const item = row('succeeded')
    item.body.availability = availability
    h.show(view([item]))
    expect(h.read().reason(item)).toBe(reason)
    h.open(item)
  }
  for (const toolReaders of [
    [],
    [...online.toolReaders!, ...online.toolReaders!],
    [{ kind: 'command', runtime: 'input', history: 'unknown' }],
  ] satisfies Machine['toolReaders'][]) {
    h.show(current, { ...online, toolReaders })
    expect(h.read().reason(r)).toBe('reader_not_ready')
    h.open(r)
  }
  h.show(current)
  expect(h.read().reason(r)).toBeUndefined()
  expect(h.requests).toHaveLength(0)
  h.open(r)
  await h.resolve(0, {
    view: 2,
    epoch: 'old',
    sessionId: 's',
    callKey: 'A',
    ok: false,
    reason: 'unavailable',
  })
  expect(h.read().pane?.reason).toBe('unavailable')
  expect(h.requests).toHaveLength(1)
  h.refresh()
  await h.resolve(1, response('result', 'history'))
  expect(h.read().pane?.detail?.blocks[0]?.text).toBe('result')
  expect(h.requests).toHaveLength(2)
})

it('机器当前连接、行内能力、已核实的段窗口、在线与否缺一不可', () => {
  const h = setup()
  const r = row()
  const data = view([r])
  const machine = (status: Machine['status']) => ({ ...online, status })
  h.show(data, machine('needs_upgrade'), false)
  expect(h.read().reason(r)).toBe('upgrade_required')
  h.show(data, machine('offline'), false)
  expect(h.read().reason(r)).toBe('offline')
  h.show(data, online, false)
  expect(h.read().reason(r)).toBe('syncing')
  h.show(data, {
    ...online,
    toolReaders: [{ kind: 'changes', runtime: 'output', history: 'changes' }],
  })
  expect(h.read().reason(r)).toBe('reader_not_ready')
  const unsupported = row()
  unsupported.body.summary.runtime = 'unsupported'
  h.show(view([unsupported]))
  expect(h.read().reason(unsupported)).toBe('unsupported')
  const mismatch = view([r])
  mismatch.members.get('10')!.revision = '7'
  h.show(mismatch)
  expect(h.read().reason(r)).toBe('syncing')
  const loading = view([r])
  loading.members.get('10')!.loading = true
  h.show(loading)
  expect(h.read().reason(r)).toBe('syncing')
  h.open(r)
  expect(h.requests).toHaveLength(0)
})

it.each(['换库', '同代重连', '同代回退'])(
  'V04 联合历史窗口、操作和详情一起核查 %s',
  async (mode) => {
    const sample = structuredClone(identityInput)
    const events = new Set<(event: LiveEvent) => void>()
    const observers = new Set<() => void>()
    let connected = true
    const socket: LiveSocket = {
      getStatus: () => (connected ? 'online' : 'reconnecting'),
      start: () => () => {},
      subscribe: () => () => {},
      listen(fn) {
        events.add(fn)
        return () => events.delete(fn)
      },
      onStatus(fn) {
        observers.add(fn)
        return () => observers.delete(fn)
      },
    }
    const value = {
      live: socket,
      me: { serverVersion: '0.1.1', edgeVersion: '0.1.1' },
      signOut: vi.fn(),
    }
    let current = sample.before,
      source = 'initial'
    const send = () =>
      events.forEach((fn) =>
        fn({
          type: 'subscribed',
          view: 2,
          session,
          epoch: current.epoch,
          revision: current.revision,
        }),
      )
    const submissions: ((data: unknown) => void)[] = []
    let requests = 0
    vi.spyOn(api, 'request').mockImplementation(async (method, path) => {
      if (method === 'POST') {
        if (path.endsWith('/detail')) requests++
        return new Promise((resolve) => submissions.push(resolve))
      }
      const location = new URL(path, window.location.origin)
      if (location.searchParams.get('epoch') !== current.epoch) throw new Error('wrong epoch')
      const { epoch, revision, card, call, id } = current
      const header = { view: 2, epoch, revision }
      const tool = row('running', call, id, revision)
      tool.body.summary.path = source
      const segment = view([tool]).records[0]!
      const page = (n: string) => ({ first: n, last: n, hasBefore: false, hasAfter: false })
      if (location.pathname.endsWith('/pending'))
        return {
          ...header,
          page: page('11'),
          records: [
            {
              kind: 'approval',
              turnId: 't',
              at,
              recordId: '11',
              revision,
              body: {
                approvalId: card,
                title: 'check',
                toolKind: 'run',
                detail: {},
                options: [{ kind: 'allow_once', optionId: 'yes', label: 'allow' }],
                state: { status: 'pending' },
              },
            },
          ],
        }
      if (location.pathname.includes('/segments/'))
        return { ...header, segment, page: page(id), records: [tool] }
      return { ...header, records: [segment], page: page(id), segments: [], turns: [] }
    })
    const { result } = renderHook(
      () => {
        const history = useHistorySession('s')
        const actions = useActions({
          session: history.session ?? session,
          history,
          socket,
          online: connected,
          refresh: history.refresh,
          applyOptions: history.applyOptions,
        })
        const detail = useToolDetail(history, online, connected, socket)
        return { history, actions, detail }
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <AccountContext.Provider value={value}>{children}</AccountContext.Provider>
        ),
      },
    )
    const active = () => result.current
    const tool = () => {
      const r = active().history.members.get('10')!.records[0]!
      if (r.kind !== 'tool_call') throw new Error('expected tool')
      return r
    }
    await act(async () => send())
    await act(async () => active().history.loadMembers('10'))
    act(() => {
      active().actions.setDraft(sample.draft)
      active().detail.open(tool())
      active().actions.answer(current.card, 'yes')
    })
    expect(submissions).toHaveLength(2)
    expect(active().detail.pane?.loading).toBe(true)
    act(() => {
      connected = false
      observers.forEach((fn) => fn())
    })
    const enabledBeforeCheck =
      !active().detail.reason(tool()) || active().actions.canAnswer(current.card)
    current =
      mode === '换库'
        ? sample.after
        : { ...sample.before, revision: mode === '同代回退' ? '7' : '8' }
    source = 'fresh'
    await act(async () => {
      connected = true
      observers.forEach((fn) => fn())
      send()
    })
    await act(async () => active().history.loadMembers('10'))
    await act(async () => {
      submissions[0]!(response('late'))
      submissions[1]!({
        view: 2,
        epoch: sample.before.epoch,
        claimedRevision: '9',
        commandId: 'stale',
      })
    })
    const { actions, detail, history } = active()
    const call = tool().body.callKey,
      card = history.pending[0]?.body.approvalId
    const stale = detail.pane?.detail?.blocks[0]?.text ?? null
    const answer = actions.waiting.has(sample.before.card) ? sample.before.card : null
    if (mode === '换库')
      expectIdentity(
        {
          draft: actions.draft,
          stale: [stale, answer].filter((v): v is string => !!v),
          enabledBeforeCheck,
          requests,
          call,
          card: card ?? null,
        },
        true,
      )
    else
      expectReopened(
        {
          active: !detail.reason(tool()) && actions.canAnswer(current.card),
          epoch: history.epoch!,
          call,
          card: card!,
          source: tool().body.summary.path!,
          revision: tool().revision,
          detail: stale,
          answer,
        },
        mode === '同代回退',
      )
  },
)

it('查询期间当前连接缩减了可读字段，恢复后不会收到旧请求的超范围应答', async () => {
  const h = setup()
  h.open()
  const limited: Machine = {
    ...online,
    toolReaders: [{ kind: 'command', runtime: 'input', history: 'input' }],
  }
  h.send({ type: 'machine', machine: limited })
  h.send({ type: 'machine', machine: online })
  expect(h.requests[0]?.signal.aborted).toBe(true)
  await h.resolve(0, response('not granted'))
  expect(h.read().pane).toBeUndefined()
})
it('成员页核对中暂停显示，原行未变化时恢复快照，不重新请求', async () => {
  const h = setup()
  h.open()
  await h.resolve(0, response('saved'))
  const checking = view()
  checking.members.get('10')!.loading = true
  h.show(checking)
  expect(h.read().pane?.detail).toBeUndefined()
  h.show(view())
  expect(h.read().pane?.detail?.blocks[0]?.text).toBe('saved')
  expect(h.requests).toHaveLength(1)
})
it('原生历史能力缺失时拒绝用历史回应运行查询', async () => {
  const r = row()
  r.body.summary.history = 'unsupported'
  const h = setup([r])
  h.open()
  await h.resolve(0, response('native', 'history'))
  expect(h.read().pane?.detail).toBeUndefined()
  expect(h.read().pane?.reason).toBe('unsupported')
})
it('已见回合结束依据时丢弃在途运行片段，只有终态确认后才允许读历史', async () => {
  const r = row()
  const h = setup([r])
  h.open()
  const ended = view([r])
  ended.records.push({
    kind: 'turn_end',
    recordId: '11',
    turnId: 't',
    revision: '9',
    at,
    body: { reason: 'completed' },
  })
  h.show(ended)
  expect(h.requests[0]?.signal.aborted).toBe(true)
  await h.resolve(0, response('late'))
  expect(h.read().pane?.detail).toBeUndefined()
  expect(h.read().reason(r)).toBeDefined()
})
it('终态先到、历史定位稍后补齐时，保留已显示片段并更新可用操作', async () => {
  const h = setup()
  h.open()
  await h.resolve(0, response('snapshot'))
  const waiting = row('succeeded', 'A', '10', '9')
  waiting.body.availability = 'pending'
  h.show(view([waiting]))
  expect(h.read().pane?.finished).toBe(true)
  expect(h.read().pane?.reason).toBe('syncing')
  h.show(view([row('succeeded', 'A', '10', '10')]))
  expect(h.read().pane?.finished).toBe(true)
  expect(h.read().pane?.detail?.blocks[0]?.text).toBe('snapshot')
  expect(h.read().pane?.reason).toBeUndefined()
  h.refresh()
  expect(h.requests).toHaveLength(2)
  expect(h.read().pane?.detail).toBeUndefined()
})
