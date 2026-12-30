import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { it, afterEach, expect, vi } from 'vitest'
import { HistoryReader, ReadError } from '../../src/driver/acp/history-reader.js'
import { ToolExecution } from '../../src/driver/acp/tool-execution.js'
import type { ToolActivity } from '../../src/driver/types.js'
import type { Step } from '../fake-agent/scenario.js'
import { gate } from '../store/helpers.js'
import { cleanup, driverOf, fake, reader } from './helpers.js'
afterEach(async () => {
  await cleanup()
  vi.restoreAllMocks()
})

const read: Step = {
  do: 'tool',
  kind: 'read',
  id: 'tool',
  titles: ['first'],
  wire: {
    name: 'exec_command',
    status: 'completed',
    rawInput: { command: 'sample' },
    rawOutput: { exit_code: 0 },
  },
}
const plan: Step = {
  do: 'permission',
  title: 'plan',
  wireAround: {
    toolCall: { toolCallId: 'plan-review:test', kind: 'switch_mode', status: 'pending' },
    options: [
      { kind: 'allow_once', optionId: 'implement_plan', name: 'Go' },
      { kind: 'reject_once', optionId: 'revise_plan', name: 'Revise' },
    ],
  },
}
async function fixture(steps: Step[]) {
  const f = await fake({ turns: [steps] })
  const driver = driverOf(f)
  const session = await driver.open({ cwd: f.dir })
  const source = reader(session)
  let ids = ['first']
  const directory = vi.fn(async () => ({ turns: ids.slice(), complete: true }))
  const latest = vi.fn(async () => ids.at(-1))
  const item = vi.fn(async (turnId: string, id: string) => ({
    data: [
      {
        turnId,
        item: {
          type: 'commandExecution',
          command: 'sample',
          status: 'completed',
          aggregatedOutput: turnId,
          id,
        },
      },
    ],
  }))
  const native = vi
    .spyOn(HistoryReader.prototype, 'open')
    .mockResolvedValue({ directory, latest, item, close: async () => {} } as unknown as Awaited<
      ReturnType<HistoryReader['open']>
    >)
  const detail = (row: ToolActivity, phase: 'history' | 'runtime' = 'history') =>
    driver.readToolDetail!(
      row.ref,
      {
        phase,
        cwd: f.dir,
        callKey: row.callKey,
        executionId: row.executionId,
        authorized: async () => true,
      },
      Date.now() + 2000,
      new AbortController().signal,
    )
  const go = async () => {
    expect(await session.prepareTools!('execution', AbortSignal.timeout(2000))).toBeUndefined()
    session.prompt('test')
  }
  return {
    f,
    session,
    source,
    detail,
    directory,
    latest,
    native,
    item,
    go,
    turns: (...turns: string[]) => (ids = turns),
  }
}
it('计划批准先固定边界，第二阶段重号也分别可查，不预取正文', async () => {
  const s = await fixture([
    read,
    plan,
    { ...read, wire: { ...read.wire, kind: 'read', sessionUpdate: 'tool_call' } },
  ])
  await s.go()
  const before = await s.source.until('approval_requested')
  const card = before.at(-1)!
  if (card.type !== 'approval_requested') throw Error()
  expect(card.plan).toBe(true)
  const changes = await s.session.prepareApproval!(card.approvalNativeId, 'implement_plan')
  const first = before
    .concat(changes)
    .filter((e) => e.type === 'activity')
    .at(-1)!
  expect(first.ref.nativeTurnId).toBe('first')
  s.turns('second', 'first')
  s.session.answerApproval(card.approvalNativeId, 'implement_plan')
  const rest = await s.source.until('turn_end')
  const second = rest.filter((e) => e.type === 'activity').at(-1)!
  expect(second.ref.nativeTurnId).toBe('second')
  expect(second.scope?.turnIds).toEqual(['second'])
  expect(second.callKey).not.toBe(first.callKey)
  expect(s.item).not.toHaveBeenCalled()
  for (const [row, value] of [
    [first, 'first'],
    [second, 'second'],
  ] as const) {
    const result = await s.detail(row)
    expect(result.detail?.blocks).toContainEqual({ kind: 'output', state: 'present', text: value })
  }
  expect(() => reader(s.session)).toThrow(/consumer/)
}, 15000)
it('运行片段不占第二个消费者，结束后清空，查询不发模型请求', async () => {
  const s = await fixture([
    {
      do: 'tool',
      kind: 'execute',
      id: 'tool',
      titles: ['start'],
      command: { command: 'sample', cwd: '/work' },
    },
    {
      do: 'tool',
      id: 'tool',
      kind: 'execute',
      titles: [],
      wire: { kind: 'switch_mode', rawInput: { command: 'foreign' } },
    },
    { do: 'title', title: 'ready' },
    { do: 'gate', file: 'end' },
  ])
  // 标题通知和后台目录核对相互独立。固定在两个版本分别读，旧引用必须失效。
  const ready = gate()
  s.directory.mockImplementationOnce(async () => {
    await ready.opened
    return { turns: ['first'], complete: true }
  })
  await s.go()
  const first = (await s.source.until('title_changed')).filter((e) => e.type === 'activity').at(-1)!
  expect(first.ref.state).toBe('pending')
  expect((await s.detail(first, 'runtime')).detail?.blocks[0]?.text).toBe('sample')
  ready.open()
  const verified = (await s.source.until('activity')).at(-1) as ToolActivity
  expect(verified).toMatchObject({ callKey: first.callKey, ref: { state: 'confirmed' } })
  expect((await s.detail(first, 'runtime')).reason).toBe('stale')
  expect((await s.detail(verified, 'runtime')).detail?.blocks[0]?.text).toBe('sample')
  await writeFile(join(s.f.dir, 'end'), '')
  await s.source.until('turn_end')
  expect((await s.detail(first, 'runtime')).reason).toBe('finished')
  expect(s.item).not.toHaveBeenCalled()
}, 15000)
it('本地搜索从首报接收运行片段，结束后只按原生编号读历史', async () => {
  const command = "/bin/bash -lc 'rg term src'"
  const tool = { do: 'tool', id: 'local_search', kind: 'search' } as const
  const s = await fixture([
    {
      ...tool,
      titles: ['search'],
      wire: { rawInput: { command, cwd: '/work', commandAction: 'search' } },
    },
    {
      ...tool,
      titles: [],
      wire: { _meta: { terminal_output_delta: { terminal_id: tool.id, data: 'partial' } } },
    },
    { do: 'title', title: 'ready' },
    { do: 'gate', file: 'end' },
    { ...tool, titles: [], wire: { status: 'completed', rawOutput: { exit_code: 0 } } },
  ])
  await s.go()
  const events = await s.source.until('title_changed')
  const first = events.find((e) => e.type === 'activity')!
  expect(first.summary).toMatchObject({
    action: 'search',
    preview: command,
    runtime: 'input_output',
  })
  const confirmed = events.find((e) => e.type === 'activity' && e.ref.state === 'confirmed')
  const active = (confirmed ?? (await s.source.until('activity')).at(-1)) as ToolActivity
  expect((await s.detail(active, 'runtime')).detail?.blocks).toEqual([
    { kind: 'command', state: 'present', text: command },
    { kind: 'output', state: 'present', text: 'partial' },
  ])
  await writeFile(join(s.f.dir, 'end'), '')
  const done = (await s.source.until('turn_end')).filter((e) => e.type === 'activity').at(-1)!
  expect(done).toMatchObject({
    callKey: first.callKey,
    summary: { status: 'succeeded', preview: command },
    ref: { itemType: 'commandExecution', itemId: tool.id, nativeTurnId: 'first' },
  })
  expect(s.item).not.toHaveBeenCalled()
  expect((await s.detail(done)).detail?.blocks).toContainEqual({
    kind: 'output',
    state: 'present',
    text: 'first',
  })
  expect(s.item).toHaveBeenCalledExactlyOnceWith('first', tool.id)
}, 15000)

it('已有会话边界读取失败不能当空目录继续定位', async () => {
  const s = await fixture([read])
  await s.go()
  await s.source.until('turn_end')
  s.native.mockRejectedValue(new ReadError())
  expect(await s.session.prepareTools!('second', AbortSignal.timeout(2000))).toBeNull()
  expect(s.item).not.toHaveBeenCalled()
}, 15000)

it('同一阶段第二个工具结束后可查，无须等整个回合', async () => {
  const s = await fixture([
    read,
    { do: 'gate', file: 'next' },
    { ...read, id: 'another' },
    { do: 'gate', file: 'finish' },
  ])
  await s.go()
  for (;;) {
    const row = (await s.source.until('activity')).at(-1) as ToolActivity
    if (row.ref.state === 'confirmed') break
  }
  await writeFile(join(s.f.dir, 'next'), '')
  const second = (await s.source.until('activity')).at(-1) as ToolActivity
  const latest =
    second.ref.state === 'confirmed'
      ? second
      : await Promise.race([
          s.source.until('activity').then((e) => e.at(-1)),
          new Promise((resolve) => setTimeout(resolve, 500)),
        ])
  expect(latest).toMatchObject({
    callKey: second.callKey,
    ref: { state: 'confirmed', nativeTurnId: 'first' },
  })
  await writeFile(join(s.f.dir, 'finish'), '')
  await s.source.until('turn_end')
}, 15000)

function lateExit() {
  return fixture([
    read,
    {
      do: 'after_turn',
      steps: [
        { do: 'gate', file: 'late' },
        {
          do: 'tool',
          id: 'late',
          kind: 'execute',
          titles: ['end'],
          wire: {
            toolCallId: 'tool',
            sessionUpdate: 'tool_call_update',
            status: 'failed',
            _meta: { terminal_exit: { terminal_id: 'tool', signal: null, exit_code: 7 } },
          },
        },
        { do: 'title', title: 'end' },
      ],
    },
  ])
}

it('最终目录核对中收到冲突退出，回合内撤销并标缺口，目录不能重新确认', async () => {
  const s = await lateExit()
  const checking = gate()
  const release = gate()
  const end = ToolExecution.prototype.end
  vi.spyOn(ToolExecution.prototype, 'end').mockImplementation(function (this: ToolExecution) {
    s.directory.mockImplementation(async () => {
      checking.open()
      await release.opened
      return { turns: ['first'], complete: true }
    })
    return end.call(this)
  })
  s.turns()
  await s.go()
  await checking.opened
  await writeFile(join(s.f.dir, 'late'), '')
  const events = await s.source.until('title_changed')
  release.open()
  const rows = events.concat(await s.source.until('turn_end')).filter((e) => e.type === 'activity')
  const first = rows[0]!
  expect(first.ref.state).toBe('pending')
  expect(rows.at(-1)).toMatchObject({
    callKey: first.callKey,
    countUncertain: true,
    ref: { state: 'conflict', bindingVersion: first.ref.bindingVersion + 1 },
  })
  expect(rows.at(-1)?.late).toBeUndefined()
  expect(rows.some((row) => row.ref.state === 'confirmed')).toBe(false)
  expect(await s.detail(first)).toEqual({ ok: false, reason: 'stale' })
  expect(s.item).not.toHaveBeenCalled()
}, 15000)

it('迟到终态冲突使用最新绑定版本，马上关闭旧查询', async () => {
  const s = await lateExit()
  await s.go()
  const row = (await s.source.until('turn_end')).filter((e) => e.type === 'activity').at(-1)!
  expect(row.ref.state).toBe('confirmed')
  await writeFile(join(s.f.dir, 'late'), '')
  const conflict = (await s.source.until('title_changed')).find((e) => e.type === 'activity')
  expect(conflict?.ref).toMatchObject({
    state: 'conflict',
    bindingVersion: row.ref.bindingVersion + 1,
    nativeTurnId: row.ref.nativeTurnId,
  })
  expect(await s.detail(row)).toEqual({ ok: false, reason: 'stale' })
}, 15000)

it('单次开始、两种结束的同号命令撤销在途详情，不再查询仅剩的一份结果', async () => {
  const s = await fixture([
    {
      do: 'tool',
      id: 'tool',
      kind: 'execute',
      titles: ['start'],
      wire: {
        rawInput: { command: 'sample' },
        _meta: { terminal_info: { terminal_id: 'tool' } },
      },
    },
    {
      do: 'tool',
      id: 'end',
      kind: 'execute',
      titles: ['first'],
      wire: {
        toolCallId: 'tool',
        sessionUpdate: 'tool_call_update',
        status: 'failed',
        _meta: { terminal_exit: { terminal_id: 'tool', exit_code: 7, signal: null } },
      },
    },
    { do: 'gate', file: 'continue' },
    {
      do: 'tool',
      id: 'other',
      kind: 'execute',
      titles: ['second'],
      wire: {
        toolCallId: 'tool',
        sessionUpdate: 'tool_call_update',
        status: 'completed',
        rawOutput: { exit_code: 0 },
      },
    },
  ])
  await s.go()
  let first: ToolActivity
  for (;;) {
    first = (await s.source.until('activity')).at(-1) as ToolActivity
    if (first.ref.state === 'confirmed' && first.summary.status === 'failed') break
  }
  const started = gate(),
    release = gate()
  const fetch = s.item.getMockImplementation()!
  s.item.mockImplementationOnce(async (...args) => {
    started.open()
    await release.opened
    return fetch(...args)
  })
  const pending = s.detail(first)
  try {
    await started.opened
    await writeFile(join(s.f.dir, 'continue'), '')
    const after = await s.source.until('turn_end')
    expect(after.filter((e) => e.type === 'activity')).toMatchObject([
      {
        callKey: first.callKey,
        first: false,
        summary: { status: 'failed' },
        ref: { state: 'conflict' },
      },
    ])
    expect(after.filter((e) => e.type === 'tool_gap')).toHaveLength(1)
  } finally {
    release.open()
  }
  expect(await pending).toEqual({ ok: false, reason: 'stale' })
  expect(await s.detail(first)).toEqual({ ok: false, reason: 'stale' })
  expect(s.item).toHaveBeenCalledTimes(1)
}, 15000)
