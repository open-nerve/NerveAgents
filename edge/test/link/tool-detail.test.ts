import { afterEach, expect, it, vi } from 'vitest'
import type {
  EdgeToCenter,
  ToolDetailRead,
  ToolDetailResult,
  ToolReaderCapability,
  ToolRef,
  ToolSummary,
} from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import type { AgentDriver, ReadResult } from '../../src/driver/types.js'
import { createToolDetails } from '../../src/link/tool-detail.js'
import { createUplink } from '../../src/link/uplink.js'
import { openSpool, type NewRecord } from '../../src/store/spool.js'
import type { RunningTurn } from '../../src/store/running-turns.js'
import { manualClock } from '../session/helpers.js'
import { cleanup, gate, tempDir } from '../store/helpers.js'
import { memoryLog, soon } from './helpers.js'

afterEach(cleanup)
const at = '2026-12-30T00:00:00.000Z'
const ref: ToolRef = {
  driver: 'codex',
  format: 1,
  bindingVersion: 2,
  state: 'confirmed',
  threadId: 'thread',
  scopeId: 'scope',
  nativeTurnId: 'native',
  itemId: 'item',
  itemType: 'commandExecution',
}
const request: ToolDetailRead = {
  type: 'tool_detail_read',
  requestId: 'req',
  machineId: 'machine',
  projectId: 'project',
  sessionId: 's',
  turnId: 't',
  callKey: 'key',
  cwd: '/work',
  phase: 'history',
  remainingMs: 8000,
  bindingVersion: 2,
  ref,
}
const cancel = {
  type: 'tool_detail_cancel',
  requestId: 'req',
  sessionId: 's',
  turnId: 't',
  callKey: 'key',
  bindingVersion: 2,
} as const
function answer(source: ToolDetailRead['phase']): ReadResult {
  return {
    ok: true,
    detail: {
      source,
      capturedAt: at,
      truncated: false,
      nativeCoverage: 'complete',
      blocks: [{ kind: 'output', state: 'present', text: 'temporary-only' }],
    },
  }
}
const mark: RunningTurn = {
  sessionId: 's',
  turnId: 't',
  cwd: '/work',
  agent: 'codex',
  nativeSessionId: 'thread',
  tracking: { executionId: 'instance', commandId: 'cmd', delivery: 'delivered' },
  lastSeq: 0,
  options: {},
  promptHash: '',
  nativeIds: [],
  pendingApprovals: [],
}
function tool(
  status: ToolSummary['status'],
  r = ref,
  kind: 'tool_call' | 'tool_update' = 'tool_call',
  callKey = 'key',
): NewRecord {
  return {
    kind,
    at,
    eventId: kind + status + callKey,
    turnId: 't',
    body: {
      callKey,
      ref: r,
      summary: { status, action: 'run_command', runtime: 'input_output', history: 'input_output' },
    },
  }
}

async function start() {
  const spool = await openSpool(await tempDir())
  const clock = manualClock()
  const sent: EdgeToCenter[] = []
  const { log, lines } = memoryLog()
  const source = Symbol()
  const marks: RunningTurn[] = []
  const line = {
    buffered: 0,
    send(m: EdgeToCenter) {
      sent.push(parseEdgeToCenter(JSON.stringify(m)))
      return true
    },
    drained: vi.fn(() => Promise.resolve()),
  }
  const uplink = createUplink({
    spool,
    connection: line,
    clock,
    log,
    rewatch: () => {},
    isOpen: () => false,
    invalidateDetails: (id, record) => details.invalidate(id, record),
  })
  const read = vi.fn<NonNullable<AgentDriver['readToolDetail']>>((_ref, state) =>
    Promise.resolve(answer(state.phase)),
  )
  const check = vi.fn<NonNullable<AgentDriver['checkToolDetail']>>(() => undefined)
  const checkDir = vi.fn<
    (
      cwd: string,
      options: { signal: AbortSignal; limitMs: number },
    ) => Promise<{ resolvedPath: string }>
  >(() => Promise.resolve({ resolvedPath: '/work' }))
  const readers = vi.fn<() => readonly ToolReaderCapability[]>(
    () =>
      [
        {
          driver: 'codex',
          format: 1,
          itemType: 'commandExecution',
          version: 'one',
          runtime: 'input_output',
          history: 'input_output',
        },
      ] as const,
  )
  const details = createToolDetails({
    machineId: 'machine',
    clock,
    uplink,
    drivers: { codex: { readToolDetail: read, checkToolDetail: check } },
    runningTurns: {
      binding: (id, turn) => marks.find((m) => m.sessionId === id && m.turnId === turn),
    },
    checkDir,
    readers,
  })
  uplink.online(source)
  const replies = () => sent.filter((m): m is ToolDetailResult => m.type === 'tool_detail_result')
  async function reply(i = 0) {
    await vi.waitFor(() => expect(replies()[i]).toBeDefined(), soon)
    return replies()[i]!
  }
  const ask = (over: Partial<ToolDetailRead> = {}, on = source) =>
    details.receive({ ...request, ...over }, on)
  async function activity(status: ToolSummary['status'] = 'running', r = ref) {
    marks.push(structuredClone(mark))
    await uplink.append('s', {
      kind: 'tool_tracking',
      turnId: 't',
      eventId: 'track',
      at,
      body: { mode: 'enabled' },
    })
    if (r.state === 'confirmed')
      await uplink.append('s', {
        kind: 'tool_scope',
        turnId: 't',
        eventId: 'scope',
        at,
        body: { scopeId: 'scope', threadId: 'thread', turnIds: ['native'] },
      })
    await uplink.append('s', tool(status, r))
  }
  return {
    spool,
    clock,
    lines,
    source,
    marks,
    line,
    uplink,
    read,
    check,
    checkDir,
    readers,
    details,
    sent,
    replies,
    reply,
    ask,
    activity,
  }
}

it('admits two reads, rejects a third immediately, and leaves approvals, heartbeats and receipts live', async () => {
  const f = await start()
  const paused = gate()
  f.read.mockImplementation(async () => {
    await paused.opened
    return answer('history')
  })
  f.ask()
  f.ask({ requestId: 'two' })
  await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(2), soon)
  f.ask({ requestId: 'three' })
  expect(f.checkDir).toHaveBeenCalledTimes(2)
  expect(await f.reply()).toMatchObject({ requestId: 'three', ok: false, reason: 'busy' })
  f.uplink.send({ type: 'command_result', commandId: 'approve', ok: true })
  f.uplink.send({
    type: 'machine_status',
    agents: [],
    os: { platform: 'linux', arch: 'x64', hostname: 'test' },
  })
  await f.uplink.append('other', {
    kind: 'agent_message',
    turnId: 't',
    nativeId: 'm',
    at,
    body: { text: 'ok' },
  })
  f.uplink.acked({ type: 'records_ack', sessionId: 'other', ackedSeq: 1 }, f.source)
  await vi.waitFor(() => expect(f.spool.pendingCount()).toBe(0), soon)
  expect(f.sent.map((m) => m.type)).toEqual([
    'tool_detail_result',
    'command_result',
    'machine_status',
    'records',
  ])
  paused.open()
  expect((await f.reply(2)).ok).toBe(true)
  expect(f.read).toHaveBeenCalledTimes(2)
  expect(f.clock.pending()).toBe(0)
  expect(JSON.stringify(f.lines)).not.toContain('temporary-only')
  expect(f.spool.pendingCount()).toBe(0)
})

it('requires the entire identity to cancel and isolates a reused request ID after reconnect', async () => {
  const f = await start()
  const paused = gate()
  f.read.mockImplementationOnce(async () => {
    await paused.opened
    return answer('history')
  })
  f.ask()
  await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce(), soon)
  const signal = f.read.mock.calls[0]![3]
  f.details.receive({ ...cancel, callKey: 'another' }, f.source)
  f.details.receive(cancel, Symbol())
  f.ask()
  expect(signal.aborted).toBe(false)
  f.uplink.offline()
  expect(signal.aborted).toBe(true)
  const newer = Symbol()
  f.uplink.online(newer)
  f.ask()
  f.ask({}, newer)
  f.details.receive(cancel, f.source)
  expect((await f.reply()).ok).toBe(true)
  paused.open()
  await f.details.stop()
  expect(f.read).toHaveBeenCalledTimes(2)
  expect(f.replies()).toHaveLength(1)
  expect(f.clock.pending()).toBe(0)
})

it.each(['cancel', 'delete', 'stop', 'timeout', 'conflict'] as const)(
  'aborts in-flight detail on %s, never returning its late payload',
  async (kind) => {
    const f = await start()
    const paused = gate()
    f.read.mockImplementationOnce(async () => {
      await paused.opened
      return answer('history')
    })
    f.ask({ remainingMs: 300 })
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce(), soon)
    const [, , deadline, signal] = f.read.mock.calls[0]!
    expect(deadline).toBe(f.clock.now() + 300)
    if (kind === 'delete') f.uplink.gone('s')
    if (kind === 'cancel') f.details.receive(cancel, f.source)
    if (kind === 'timeout') f.clock.advance(300)
    if (kind === 'stop') void f.details.stop()
    if (kind === 'conflict')
      await f.uplink.append(
        's',
        tool('failed', { ...ref, state: 'conflict', bindingVersion: 3 }, 'tool_update'),
      )
    expect(signal.aborted).toBe(true)
    if (kind === 'timeout') expect((await f.reply()).reason).toBe('timeout')
    paused.open()
    await f.details.stop()
    expect(f.replies().every((r) => !r.ok && !r.detail)).toBe(true)
    expect(f.clock.pending()).toBe(0)
  },
)

it('uses one deadline including the directory subprocess and checks ownership before invoking the driver', async () => {
  const f = await start()
  const paused = gate()
  f.checkDir.mockImplementationOnce(async () => {
    await paused.opened
    return { resolvedPath: '/work' }
  })
  f.ask({ remainingMs: 9000 })
  await vi.waitFor(() => expect(f.checkDir).toHaveBeenCalledOnce(), soon)
  const [, options] = f.checkDir.mock.calls[0]!
  expect(options.limitMs).toBe(8000)
  f.clock.advance(8000)
  expect(options.signal.aborted).toBe(true)
  expect((await f.reply()).reason).toBe('timeout')
  paused.open()
  await f.details.stop()
  expect(f.read).not.toHaveBeenCalled()
})

it('rejects mismatched ownership, scope, format, capabilities and phase without driver IO', async () => {
  const f = await start()
  await f.activity()
  const cases: Partial<ToolDetailRead>[] = [
    { machineId: 'other' },
    { projectId: '' },
    { cwd: '/other' },
    { bindingVersion: 1 },
    { ref: { ...ref, threadId: 'other' } },
    { ref: { ...ref, scopeId: 'other' } },
    { ref: { ...ref, nativeTurnId: 'other' } },
    { ref: { ...ref, itemType: 'fileChange' } },
    { ref: { ...ref, itemId: 'other' } },
    { ref: { ...ref, state: 'conflict' } },
    { ref: { ...ref, format: 2 as 1 } },
    { turnId: 'other' },
    { callKey: 'other' },
    { phase: 'history' },
  ]
  for (const [i, row] of cases.entries()) {
    f.ask({ requestId: 'case' + i, phase: 'runtime', ...row })
    expect((await f.reply(i)).ok).toBe(false)
  }
  expect(f.read).not.toHaveBeenCalled()
})

it('requires the active instance, admits an earlier completed item, and never returns a stale snapshot', async () => {
  const f = await start()
  await f.activity()
  f.ask({ phase: 'runtime' })
  expect((await f.reply()).detail?.source).toBe('runtime')
  expect(f.check).toHaveBeenCalledWith(
    ref,
    expect.objectContaining({ callKey: 'key', executionId: 'instance', phase: 'runtime' }),
  )
  await f.uplink.append('s', tool('succeeded', ref, 'tool_update'))
  f.ask({ requestId: 'ended', phase: 'runtime' })
  expect((await f.reply(1)).detail?.source).toBe('history')
  expect(f.read.mock.calls.map(([, s]) => s.phase)).toEqual(['runtime', 'history'])
  expect(f.marks).toHaveLength(1)
})

it('cannot upgrade a pending binding to a guessed historical reference', async () => {
  const f = await start()
  const pending: ToolRef = {
    driver: 'codex',
    format: 1,
    state: 'pending',
    scopeId: 'scope',
    itemId: 'item',
    threadId: 'thread',
    itemType: 'commandExecution',
    bindingVersion: 1,
  }
  await f.activity('failed', pending)
  f.ask({ phase: 'runtime', ref: pending, bindingVersion: 1 })
  expect((await f.reply()).reason).toBe('finished')
  expect(f.read).not.toHaveBeenCalled()
})

it('rechecks a queued result against the driver and discards it on conflict before the update reaches disk', async () => {
  const f = await start()
  const paused = gate()
  f.line.drained.mockImplementation(() => paused.opened)
  f.ask()
  await vi.waitFor(() => expect(f.line.drained).toHaveBeenCalledOnce(), soon)
  f.check.mockReturnValue('stale')
  paused.open()
  expect(await f.reply()).toMatchObject({ ok: false, reason: 'stale' })
  expect(f.replies()[0]).not.toHaveProperty('detail')
})

it('consults pending corrections after rotation of the per-turn log, even while a receipt waits for disk', async () => {
  const f = await start()
  await f.activity('failed')
  await f.uplink.append(
    's',
    tool('failed', { ...ref, state: 'conflict', bindingVersion: 3 }, 'tool_update'),
  )
  await f.uplink.append('s', {
    kind: 'turn_end',
    turnId: 't',
    eventId: 'end',
    at,
    body: { reason: 'completed' },
  })
  f.marks.length = 0
  await f.uplink.append('s', {
    kind: 'tool_tracking',
    turnId: 'next',
    eventId: 'new',
    at,
    body: { mode: 'enabled' },
  })
  expect(f.spool.progress('s', 't')).toHaveLength(0)
  const paused = gate()
  const real = f.spool.applyAck
  vi.spyOn(f.spool, 'applyAck').mockImplementation(async (...args) => {
    await paused.opened
    await real(...args)
  })
  f.uplink.acked({ type: 'records_ack', sessionId: 's', ackedSeq: 1 }, f.source)
  f.ask()
  expect((await f.reply()).ok).toBe(false)
  expect(f.read).not.toHaveBeenCalled()
  paused.open()
  await vi.waitFor(() => expect(f.spool.confirmed('s')).toBe(1), soon)
})

it('does not expose driver errors, invalid detail, or data after losing access', async () => {
  const f = await start()
  f.read.mockRejectedValueOnce(new Error('temporary-only'))
  f.read.mockResolvedValueOnce({ ok: true, detail: { ...answer('history').detail!, blocks: [] } })
  f.read.mockImplementationOnce(async (_r, state, _, signal) => {
    f.checkDir.mockResolvedValueOnce({ resolvedPath: '/other' })
    await state.authorized(signal)
    return answer('history')
  })
  for (let i = 0; i < 3; i++) {
    f.ask({ requestId: 'case' + i })
    expect((await f.reply(i)).ok).toBe(false)
  }
  expect(JSON.stringify([f.lines, f.replies()])).not.toContain('temporary-only')
})

it('拒绝尚未轮到落盘的冲突，且断线后不依赖旧连接上的内存判断', async () => {
  const f = await start()
  await f.activity('succeeded')
  const paused = gate()
  const real = f.spool.append
  vi.spyOn(f.spool, 'append').mockImplementationOnce(async (...args) => {
    await paused.opened
    return real(...args)
  })
  const writing = f.uplink.append(
    's',
    tool('failed', { ...ref, state: 'conflict', bindingVersion: 3 }, 'tool_update'),
  )
  try {
    f.ask()
    expect((await f.reply()).ok).toBe(false)
    expect(f.read).not.toHaveBeenCalled()
  } finally {
    paused.open()
    await writing
  }
  const next = Symbol()
  f.uplink.online(next)
  f.ask({}, next)
  expect((await f.reply(1)).ok).toBe(false)
  expect(f.read).not.toHaveBeenCalled()
})

it('确认已经清掉旧进度的最后一条冲突，但处理尚未完成时仍拒读', async () => {
  const f = await start()
  await f.activity('succeeded')
  await f.uplink.append(
    's',
    tool('failed', { ...ref, state: 'conflict', bindingVersion: 3 }, 'tool_update'),
  )
  await f.uplink.append('s', {
    kind: 'turn_end',
    turnId: 't',
    eventId: 'end',
    at,
    body: { reason: 'completed' },
  })
  f.marks.length = 0
  await f.uplink.append('s', {
    kind: 'tool_tracking',
    turnId: 'next',
    eventId: 'new',
    at,
    body: { mode: 'enabled' },
  })
  const paused = gate(),
    cleared = gate()
  const real = f.spool.applyAck
  vi.spyOn(f.spool, 'applyAck').mockImplementation(async (...args) => {
    await real(...args)
    if (args[0].ackedSeq === 4) {
      cleared.open()
      await paused.opened
    }
  })
  for (let i = 1; i <= 4; i++)
    f.uplink.acked({ type: 'records_ack', sessionId: 's', ackedSeq: i }, f.source)
  await cleared.opened
  try {
    expect(f.spool.pending('s')[0]?.kind).toBe('turn_end')
    f.ask()
    expect((await f.reply()).ok).toBe(false)
    expect(f.read).not.toHaveBeenCalled()
  } finally {
    paused.open()
  }
})

it('拒收回执到达后即使正在等盘，也不能继续返回原引用的正文', async () => {
  const f = await start()
  await f.activity('succeeded')
  const paused = gate()
  const real = f.spool.applyAck
  vi.spyOn(f.spool, 'applyAck').mockImplementation(async (...args) => {
    await paused.opened
    await real(...args)
  })
  for (let i = 1; i <= 3; i++)
    f.uplink.acked(
      {
        type: 'records_ack',
        sessionId: 's',
        ackedSeq: i,
        ...(i === 3 && { rejected: [{ seq: i, reason: 'invalid_record' as const }] }),
      },
      f.source,
    )
  try {
    f.ask()
    expect((await f.reply()).ok).toBe(false)
    expect(f.read).not.toHaveBeenCalled()
  } finally {
    paused.open()
    await vi.waitFor(() => expect(f.spool.confirmed('s')).toBe(3), soon)
  }
})

it('同一连接删会话并清理完成后，不会把它当成已轮换进度的旧历史', async () => {
  const f = await start()
  await f.uplink.drop('s')
  expect(f.uplink.canRead(f.source, 's')).toBe(false)
})

it('运行记录已更新到另一个绑定版本，旧的待确认请求只能说明已结束', async () => {
  const f = await start()
  await f.activity('succeeded')
  const pending: ToolRef = {
    driver: 'codex',
    format: 1,
    bindingVersion: 1,
    state: 'pending',
    scopeId: 'scope',
    threadId: 'thread',
    itemId: 'item',
    itemType: 'commandExecution',
  }
  f.ask({ phase: 'runtime', bindingVersion: 1, ref: pending })
  expect((await f.reply()).reason).toBe('finished')
  expect(f.read).not.toHaveBeenCalled()
})

it.each([
  'cancel',
  'reconnect',
  'delete',
  'timeout',
  'finish',
  'capability',
  'reduced',
  'pause',
  'stop',
] as const)('慢连接上正文已排队，%s 仍可阻止发送', async (kind) => {
  const f = await start()
  await f.activity()
  const paused = gate()
  f.line.drained.mockImplementation(() => paused.opened)
  f.ask({ phase: 'runtime' })
  await vi.waitFor(() => expect(f.line.drained).toHaveBeenCalledOnce(), soon)
  // 前面守着控制消息时，详情不能拖住其他会话的输出。
  for (let i = 0; i < 80; i++)
    f.uplink.live.emit('other', 'turn', {
      kind: 'message_delta',
      messageId: 'piece',
      offset: i,
      text: 'x',
    })
  expect(f.sent.filter((m) => m.type === 'live')).toHaveLength(80)
  if (kind === 'cancel') f.details.receive(cancel, f.source)
  if (kind === 'reconnect') f.uplink.online(Symbol())
  if (kind === 'delete') f.uplink.gone('s')
  if (kind === 'timeout') f.clock.advance(8000)
  if (kind === 'finish') await f.uplink.append('s', tool('succeeded', ref, 'tool_update'))
  if (kind === 'capability') f.readers.mockReturnValue([])
  if (kind === 'reduced') f.readers.mockReturnValue([{ ...f.readers()[0]!, runtime: 'input' }])
  if (kind === 'pause') f.uplink.pause('s', f.source)
  if (kind === 'stop') await f.details.stop()
  paused.open()
  if (kind === 'finish') expect((await f.reply()).reason).toBe('finished')
  if (kind === 'timeout') expect((await f.reply()).reason).toBe('timeout')
  if (kind === 'capability') expect((await f.reply()).reason).toBe('unavailable')
  if (kind === 'reduced') expect((await f.reply()).reason).toBe('stale')
  if (kind === 'pause')
    await vi.waitFor(() => expect(() => f.spool.assertReady('s')).toThrow(), soon)
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)))
  expect(f.replies().every((row) => !row.detail && !row.ok)).toBe(true)
  expect(f.clock.pending()).toBe(0)
  if (kind === 'pause') await f.spool.retry('s')
})

it('同一原生条目有第二个调用键即拒读，跨原生回合重号不影响原行', async () => {
  const f = await start()
  await f.activity('succeeded')
  await f.uplink.append(
    's',
    tool(
      'succeeded',
      { ...ref, scopeId: 'otherScope', nativeTurnId: 'otherTurn' },
      'tool_call',
      'other',
    ),
  )
  f.ask()
  expect((await f.reply()).ok).toBe(true)
  await f.uplink.append('s', tool('succeeded', ref, 'tool_call', 'collision'))
  f.ask({ requestId: 'collided' })
  expect((await f.reply(1)).ok).toBe(false)
  expect(f.read).toHaveBeenCalledOnce()
})
