import { gate } from '../store/helpers.js'
import { afterEach, expect, it, vi } from 'vitest'
import { AsyncQueue } from '../../src/driver/async-queue.js'
import type { DriverEvent, DriverSession, ToolActivity } from '../../src/driver/types.js'
import { EdgeError } from '../../src/errors.js'
import { lateReceipts } from '../store/recovery-cases.js'
import { cleanup, start } from './helpers.js'

afterEach(cleanup)

function setup() {
  const events = new AsyncQueue<DriverEvent>()
  const prompt = vi.fn<DriverSession['prompt']>()
  const cancel = vi.fn()
  let executionId = 'none'
  const driver: DriverSession = {
    nativeSessionId: 'thread_test',
    options: { model: null, effort: null, mode: null },
    async prepareTools(id) {
      executionId = id
      return 'old'
    },
    prompt,
    cancel,
    answerApproval() {},
    async setOption() {
      return this.options
    },
    events,
    async close() {
      events.end()
    },
  }
  const row = (
    key: string,
    status: ToolActivity['summary']['status'] = 'unknown',
  ): ToolActivity => ({
    type: 'activity',
    executionId,
    callKey: key,
    first: true,
    ref: {
      driver: 'codex',
      format: 1,
      bindingVersion: 1,
      scopeId: 'scope',
      state: 'pending',
      threadId: 'thread_test',
      itemId: 'call_test',
      itemType: 'commandExecution',
    },
    summary: { action: 'run_command', runtime: 'unsupported', history: 'unknown', status },
  })
  return { events, prompt, cancel, row, driver }
}
async function tracked(opts: Parameters<typeof start>[1] = {}) {
  const d = setup()
  const s = await start(
    {},
    {
      ...opts,
      driver: (base) => ({
        ...base,
        async open() {
          return d.driver
        },
      }),
    },
  )
  const run = (id = 't1') =>
    s.manager.prompt(s.params({ turnId: id, trackTools: true }), undefined, 'cmd_' + id)
  return { ...s, ...d, run }
}
const storage = () => new EdgeError('storage_error', 'write failed')
const end = { type: 'turn_end', reason: 'completed' } as const

it('准备、尝试和接收先后落盘，首批消息和结尾不能抢在启用前面', async () => {
  const order: string[] = []
  const release = gate()
  const s = await tracked({
    marks: (m) => ({
      ...m,
      async mark(id, t) {
        order.push(t.tracking?.delivery ?? 'missing')
        await m.mark(id, t)
      },
      async advance(...args) {
        order.push(args[2])
        if (args[2] === 'delivered') await release.opened
        await m.advance(...args)
      },
    }),
    records: (q) => ({
      ...q,
      async append(...args) {
        order.push(args[1].kind)
        return q.append(...args)
      },
    }),
  })
  s.prompt.mockImplementation(() => {
    order.push('prompt')
    s.events.push({ type: 'message_delta', messageId: 'n', text: 'early' })
    s.events.push({ type: 'message_done', messageId: 'n' })
    s.events.push(end)
  })
  const task = s.run()
  try {
    await vi.waitFor(() => expect(s.prompt).toHaveBeenCalledOnce())
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(order).toEqual(['prepared', 'attempting', 'prompt', 'delivered'])
    expect(s.marks.all()[0]?.tracking).toMatchObject({
      before: 'old',
      delivery: 'attempting',
      commandId: 'cmd_t1',
    })
    expect(s.records()).toEqual([])
  } finally {
    release.open()
    await task
  }
  await s.ended()
  expect(order.slice(4)).toEqual(['tool_tracking', 'agent_message', 'turn_end'])
  expect(s.records().every((r) => r.eventId)).toBe(true)
})
it('尝试标记写失败不能触碰派活接口', async () => {
  const s = await tracked({
    marks: (m) => ({
      ...m,
      async advance() {
        throw storage()
      },
    }),
  })
  await expect(s.run()).rejects.toMatchObject({ code: 'storage_error' })
  expect(s.prompt).not.toHaveBeenCalled()
  expect(s.marks.all()).toEqual([])
})
it('发送过程退出不得重试，不凭相同的输入补历史', async () => {
  const s = await tracked()
  s.prompt.mockImplementation(() => {
    s.events.end()
    throw new EdgeError('adapter_exited', 'lost')
  })
  await expect(s.run()).rejects.toMatchObject({ code: 'command_result_unknown' })
  expect(s.prompt).toHaveBeenCalledOnce()
  expect(s.marks.all()[0]?.tracking?.delivery).toBe('attempting')
  expect(s.records()).toEqual([])
})
it.each(['delivered', 'enabled'])('发送后 %s 写失败，停止执行并保留最后的标记', async (fail) => {
  const s = await tracked({
    marks: (m) => ({
      ...m,
      async advance(...args) {
        if (fail === args[2]) throw storage()
        await m.advance(...args)
      },
    }),
    records: (q) => ({
      ...q,
      async append(...args) {
        if (fail === 'enabled') throw storage()
        return q.append(...args)
      },
    }),
  })
  s.prompt.mockImplementation(() => {
    s.events.push(s.row('early'))
  })
  await expect(s.run()).resolves.toEqual({ nativeSessionId: 'thread_test' })
  expect(s.cancel).toHaveBeenCalledOnce()
  expect(s.marks.all()[0]?.tracking?.delivery).toBe(fail === 'enabled' ? 'delivered' : 'attempting')
  await expect(s.run('t2')).rejects.toMatchObject({ code: 'storage_error' })
  expect(s.prompt).toHaveBeenCalledOnce()
  expect(s.records()).toEqual([])
})
it('缓冲有上限，溢出后停止回合并留缺口', async () => {
  const release = gate()
  const s = await tracked({
    marks: (m) => ({
      ...m,
      async advance(...args) {
        if (args[2] === 'delivered') await release.opened
        await m.advance(...args)
      },
    }),
  })
  s.prompt.mockImplementation(() => {
    for (let i = 0; i < 1024; i++)
      s.events.push({ type: 'message_delta', messageId: 'one', text: 'a' })
  })
  const task = s.run()
  try {
    await vi.waitFor(() => expect(s.cancel).toHaveBeenCalledOnce())
  } finally {
    release.open()
    await task
  }
  s.events.push(end)
  await s.ended()
  expect(
    s
      .records()
      .filter((r) => r.kind === 'tool_tracking')
      .map((r) => r.body.mode),
  ).toEqual(['enabled', 'incomplete'])
})
it('新回合进行中，迟到失败只补原未知行，已知成功保留，重复和外来回执忽略', async () => {
  const s = await tracked()
  await s.run()
  const unknown = s.row('original')
  const known = s.row('done', 'succeeded')
  s.events.push(unknown)
  s.events.push(known)
  s.events.push(end)
  await s.ended()
  await s.run('t2')
  const count = s.records().length
  const input = lateReceipts[1]
  expect(input).toMatchObject({
    threadId: unknown.ref.threadId,
    itemId: unknown.ref.itemId,
    turnId: 't1',
  })
  const late = (e: ToolActivity): ToolActivity => ({
    ...e,
    first: false,
    late: true,
    summary: { ...e.summary, status: input.status },
  })
  s.events.push(late({ ...unknown, executionId: 'other' }))
  s.events.push(late({ ...unknown, ref: { ...unknown.ref, itemId: 'other' } }))
  s.events.push(late(known))
  s.events.push(late(unknown))
  s.events.push(late(unknown))
  await vi.waitFor(() => expect(s.records().length).toBeGreaterThan(count))
  expect(s.records().slice(count)).toMatchObject([
    {
      kind: 'tool_update',
      turnId: 't1',
      body: { callKey: 'original', summary: { status: 'failed' } },
    },
  ])
  expect(s.marks.all().map((m) => m.turnId)).toEqual(['t2'])
  s.events.push(end)
  await s.ended('t2')
  expect(s.records('t1').filter((r) => r.kind === 'turn_end')).toHaveLength(1)
})

it('派活刚交出就结束，迟到更新等原结尾写成才落盘', async () => {
  const release = gate()
  const s = await tracked({
    marks: (m) => ({
      ...m,
      async advance(...args) {
        if (args[2] === 'delivered') await release.opened
        await m.advance(...args)
      },
    }),
  })
  s.prompt.mockImplementation(() => {
    const row = s.row('one')
    s.events.push(row)
    s.events.push(end)
    s.events.push({
      ...row,
      first: false,
      late: true,
      summary: { ...row.summary, status: 'succeeded' },
    })
  })
  const task = s.run()
  try {
    await vi.waitFor(() => expect(s.prompt).toHaveBeenCalledOnce())
  } finally {
    release.open()
    await task
  }
  await vi.waitFor(() =>
    expect(s.records().at(-1)).toMatchObject({
      kind: 'tool_update',
      turnId: 't1',
      body: { summary: { status: 'succeeded' } },
    }),
  )
  expect(s.records()[2]).toMatchObject({
    body: { ref: { state: 'unavailable', bindingVersion: 2 }, summary: { status: 'unknown' } },
  })
  expect(s.records().map((r) => r.kind)).toEqual([
    'tool_tracking',
    'tool_call',
    'tool_update',
    'turn_end',
    'tool_update',
  ])
})
it('接收落盘期间取消只交给驱动一次，结尾仍需可靠记录', async () => {
  const release = gate()
  const s = await tracked({
    marks: (m) => ({
      ...m,
      async advance(...args) {
        if (args[2] === 'delivered') await release.opened
        await m.advance(...args)
      },
    }),
  })
  const task = s.run()
  try {
    await vi.waitFor(() => expect(s.prompt).toHaveBeenCalledOnce())
    await s.manager.cancel('s1', 't1')
  } finally {
    release.open()
    await task
  }
  expect(s.cancel).toHaveBeenCalledOnce()
  s.events.push({ type: 'turn_end', reason: 'cancelled' })
  await s.ended()
  expect(s.marks.all()).toEqual([])
})

it('上次的指令结果晚到，清标记时不能误删重开的会话', async () => {
  const one = setup(),
    two = setup()
  let fresh = true
  const s = await start(
    {},
    {
      driver: (base) => ({
        ...base,
        async open() {
          if (!fresh) return two.driver
          fresh = false
          return one.driver
        },
      }),
    },
  )
  let clear: (() => Promise<void>) | undefined
  await s.manager.prompt(
    s.params({ trackTools: true }),
    (f) => {
      clear = f
      return true
    },
    'cmd_t1',
  )
  one.events.push(end)
  await s.ended()
  await vi.waitFor(() => expect(clear).toBeDefined())
  one.events.end()
  await vi.waitFor(() => expect(s.manager.isOpen('s1')).toBe(false))
  await expect(
    s.manager.prompt(s.params({ trackTools: true }), undefined, 'cmd_t2'),
  ).rejects.toMatchObject({ code: 'storage_error' })
  expect(s.manager.isOpen('s1')).toBe(true)
  await clear!()
  expect(s.manager.isOpen('s1')).toBe(true)
  await s.manager.prompt(s.params({ trackTools: true }), undefined, 'cmd_t3')
  two.events.push(end)
  await s.ended()
})

it('迟到结果第一次写入失败，下一轮等原记录重试成功才能开始', async () => {
  const writes: unknown[] = []
  let failed = false
  const s = await tracked({
    records: (q) => ({
      ...q,
      async append(...args) {
        const r = args[1]
        if (r.kind === 'tool_update' && r.body.summary.status === 'failed') {
          writes.push(structuredClone(r))
          if (!failed) {
            failed = true
            throw storage()
          }
        }
        return q.append(...args)
      },
    }),
  })
  await s.run()
  const row = s.row('one')
  s.events.push(row)
  s.events.push(end)
  await s.ended()
  s.events.push({ ...row, first: false, late: true, summary: { ...row.summary, status: 'failed' } })
  await s.clock.untilArmed(5000)
  await expect(s.run('t2')).rejects.toMatchObject({ code: 'storage_error' })
  s.clock.advance(5000)
  await vi.waitFor(() =>
    expect(s.records().at(-1)).toMatchObject({
      kind: 'tool_update',
      body: { summary: { status: 'failed' } },
    }),
  )
  expect(writes).toHaveLength(2)
  expect(writes[0]).toEqual(writes[1])
  await s.run('t3')
  s.events.push(end)
  await s.ended('t3')
})

it('复查：关停应排空已经接收的迟到结果', async () => {
  const busy = gate(),
    release = gate()
  let first = true
  const s = await tracked({
    records: (r) => ({
      ...r,
      async append(...args) {
        const entry = args[1]
        if (entry.kind === 'tool_update' && entry.body.summary.status === 'failed' && first) {
          first = false
          busy.open()
          await release.opened
        }
        return r.append(...args)
      },
    }),
  })
  await s.run()
  const row1 = s.row('a'),
    row2 = s.row('b')
  row2.ref.itemId = 'b'
  for (const row of [row1, row2]) s.events.push(row)
  s.events.push(end)
  await s.ended()
  for (const row of [row1, row2])
    s.events.push({
      ...row,
      late: true,
      first: false,
      summary: { ...row.summary, status: 'failed' },
    })
  await busy.opened
  await new Promise<void>((r) => setImmediate(r))
  const stopped = s.manager.stop()
  await new Promise<void>((r) => setImmediate(r))
  release.open()
  await stopped
  expect(
    s.records().filter((r) => r.kind === 'tool_update' && r.body.summary.status === 'failed'),
  ).toHaveLength(2)
})
it('复查：交付阶段冻结已排队的工具通知', async () => {
  const busy = gate(),
    release = gate()
  const s = await tracked({
    marks: (m) => ({
      ...m,
      async advance(...args) {
        if (args[2] === 'delivered') {
          busy.open()
          await release.opened
        }
        await m.advance(...args)
      },
    }),
  })
  const task = s.run()
  await busy.opened
  const row = s.row('a', 'running')
  s.events.push(row)
  await new Promise<void>((r) => setImmediate(r))
  row.summary.status = 'succeeded'
  s.events.push({ ...row, first: false })
  s.events.push(end)
  release.open()
  await task
  await s.ended()
  expect(s.records()[1]).toMatchObject({
    kind: 'tool_call',
    body: { summary: { status: 'running' } },
  })
})

it('同步答复要等原卡的已答记录真正落盘，才能回报指令成功', async () => {
  const writing = gate(),
    release = gate()
  const s = await tracked({
    records(q) {
      return {
        ...q,
        async append(...args) {
          if (args[1].kind === 'approval_resolved') {
            writing.open()
            await release.opened
          }
          return q.append(...args)
        },
      }
    },
  })
  await s.run()
  s.events.push({
    type: 'approval_requested',
    approvalNativeId: 'plan',
    plan: true,
    toolKind: 'switch_mode',
    title: 'Plan',
    detail: {},
    options: [{ optionId: 'implement_plan', kind: 'allow_once', label: 'go' }],
  })
  const asked = await s.recorded('approval_requested')
  const done = vi.fn()
  const answer = s.manager
    .answerApproval('s1', asked.body.approvalId, 'implement_plan', 'cmd')
    .then(done)
  try {
    await writing.opened
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(done).not.toHaveBeenCalled()
  } finally {
    release.open()
    await answer
  }
  expect(done).toHaveBeenCalledOnce()
  expect(s.spool.progress('s1', 't1')).toContainEqual(
    expect.objectContaining({ kind: 'approval_resolved', eventId: 'cmd', outcome: 'answered' }),
  )
  s.events.push(end)
  await s.ended()
})

it('原回合结束后才发现重号，只给原回合标一次缺口，不改变新回合', async () => {
  const s = await tracked()
  await s.run()
  const first = s.row('first', 'succeeded')
  const second = s.row('second', 'failed')
  second.ref.itemId = 'another'
  s.events.push(first)
  s.events.push(second)
  s.events.push(end)
  await s.ended()
  await s.run('t2')
  const count = s.records().length
  for (const row of [first, first, second]) {
    s.events.push({
      ...row,
      first: false,
      late: true,
      countUncertain: true,
      ref: { ...row.ref, bindingVersion: 3, state: 'conflict' },
    })
  }
  await vi.waitFor(() => expect(s.records().length).toBeGreaterThanOrEqual(count + 2))
  s.events.push(end)
  await s.ended('t2')
  await s.manager.stop()
  expect(s.records('t1').slice(-3)).toMatchObject([
    { kind: 'tool_update', body: { callKey: 'first', ref: { state: 'conflict' } } },
    { kind: 'tool_tracking', body: { mode: 'incomplete' } },
    { kind: 'tool_update', body: { callKey: 'second', ref: { state: 'conflict' } } },
  ])
  expect(s.records('t2').map((r) => r.kind)).toEqual(['tool_tracking', 'turn_end'])
})
