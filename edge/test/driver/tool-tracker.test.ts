import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isDurableRecord } from '@nerveagents/protocol/validate'
import { Translator } from '../../src/driver/acp/translate.js'
import type { DriverEvent } from '../../src/driver/types.js'

const start = (extra: object = {}, toolCallId = 'call') => ({
  sessionUpdate: 'tool_call',
  kind: 'execute',
  title: 'TITLE_MARK',
  status: 'in_progress',
  toolCallId,
  ...extra,
})
const command = start({ rawInput: { command: 'INPUT_MARK' } })
const update = (extra: object = {}, toolCallId = 'call') => ({
  sessionUpdate: 'tool_call_update',
  toolCallId,
  ...extra,
})
const terminal = (exit_code: number | null, terminal_id = 'call') => ({
  _meta: { terminal_exit: { terminal_id, exit_code, signal: null } },
})
const exit = (exit_code: number | null, terminal_id = 'call') =>
  update({
    status: exit_code === 0 ? 'completed' : 'failed',
    ...terminal(exit_code, terminal_id),
  })
const calls = (events: DriverEvent[]) => events.filter((e) => e.type === 'activity')
const current = (events: DriverEvent[]) => calls(events).at(-1)!
const active = { threadId: 'thread_test', executionId: 'execution', scopeId: 'scope' }

describe('调用归并', () => {
  it('前次确已结束、结构化输入不同才另起一行，并先让前一行停用引用', () => {
    const t = new Translator()
    const first = current(t.update(command))
    const done = current(t.update(exit(0)))
    expect(first).toMatchObject({
      first: true,
      summary: { status: 'running' },
      ref: { state: 'pending' },
    })
    expect(done).toMatchObject({
      first: false,
      callKey: first.callKey,
      summary: { status: 'succeeded' },
    })
    const [original, retry] = calls(t.update(start({ rawInput: { command: 'NEXT_MARK' } })))
    expect(original).toMatchObject({
      first: false,
      callKey: first.callKey,
      summary: { status: 'succeeded' },
      ref: { state: 'conflict' },
    })
    expect(retry).toMatchObject({
      first: true,
      summary: { status: 'running' },
      ref: { state: 'conflict' },
    })
    expect(retry!.callKey).not.toBe(first.callKey)
    expect(current(t.update(exit(7)))).toMatchObject({
      callKey: retry!.callKey,
      summary: { status: 'failed' },
    })
    expect(t.update(update({ status: 'in_progress' }))).toEqual([])
  })

  it.each([0, 7])(
    '输入相同且两次结束未必一致，保留第一份结果，禁止猜测引用（第二次退出 %i）',
    (code) => {
      const t = new Translator()
      const first = current(t.update(start({ rawInput: { command: 'INPUT_MARK', cwd: '/w' } })))
      t.update(exit(7))
      const repeated = t.update(start({ rawInput: { cwd: '/w', command: 'INPUT_MARK' } }))
      expect(repeated).toMatchObject([
        {
          callKey: first.callKey,
          first: false,
          summary: { status: 'failed' },
          ref: { state: 'conflict' },
        },
        { type: 'tool_gap' },
      ])
      expect(t.update(exit(code))).toEqual([])
      expect(t.boundary()).toEqual([])
    },
  )

  it.each([
    [
      update({ ...terminal(0), status: 'completed', rawInput: { command: 'previous' } }),
      command,
      exit(7),
    ],
    [
      update({ status: 'completed', rawOutput: { exit_code: 0 }, rawInput: { command: ['a'] } }),
      start({ rawInput: { command: ['b'] } }),
      update({ status: 'failed', rawOutput: { exit_code: 7 } }),
    ],
    [
      update({ status: 'completed', rawInput: { server: 's', tool: 'a', arguments: {} } }),
      start({ rawInput: { server: 's', tool: 'b', arguments: {} } }),
      update({ status: 'failed', rawOutput: { error: {} } }),
    ],
  ])('独立结束首报有明确输入，随后同号异输入另起一行并停用双方引用 %#', (end, next, result) => {
    const t = new Translator()
    const first = current(t.update(end))
    expect(first.summary.status).toBe('succeeded')
    const rows = t.update(next)
    expect(rows).toMatchObject([
      {
        first: false,
        callKey: first.callKey,
        summary: { status: 'succeeded' },
        ref: { state: 'conflict' },
      },
      { first: true, summary: { status: 'running' }, ref: { state: 'conflict' } },
    ])
    const retry = current(rows)
    expect(retry.callKey).not.toBe(first.callKey)
    expect(current(t.update(result))).toMatchObject({
      callKey: retry.callKey,
      summary: { status: 'failed' },
      ref: { state: 'conflict' },
    })
  })

  it.each([
    exit(0),
    update({ ...terminal(0), status: 'completed', rawInput: { command: 'INPUT_MARK' } }),
    update({ ...terminal(0), status: 'completed', rawInput: { cwd: '/work' } }),
    update({ ...terminal(-1), status: 'failed', rawInput: { command: 'previous' } }),
  ])('结束首报后无法证明两次独立执行，只撤销原行并标记缺口 %#', (end) => {
    const t = new Translator()
    const first = current(t.update(end))
    expect(t.update(command)).toMatchObject([
      { first: false, callKey: first.callKey, ref: { state: 'conflict' } },
      { type: 'tool_gap' },
    ])
    expect(t.update(exit(7))).toEqual([])
  })

  it('MCP 独立结束首报省略参数时，不把缺字段当作空参数来区分两次执行', () => {
    const t = new Translator()
    const tool = { server: 's', tool: 'a' }
    const first = current(t.update(update({ status: 'completed', rawInput: tool })))
    expect(t.update(start({ rawInput: { ...tool, arguments: { value: 1 } } }))).toMatchObject([
      { first: false, callKey: first.callKey, ref: { state: 'conflict' } },
      { type: 'tool_gap' },
    ])
  })

  it('缺少开始、进度、一次以上重试和重复到达的早期状态', () => {
    const t = new Translator()
    expect(t.update(update({ status: 'in_progress' }))).toEqual([])
    expect(current(t.update(exit(7))).summary.status).toBe('failed')
    expect(t.update(update({ status: 'pending' }))).toEqual([])
    const retries = ['second', 'third'].map((id) => current(t.update(start({}, id))))
    expect(new Set(retries.map((r) => r.callKey)).size).toBe(2)
    expect(t.update(update({ status: 'pending' }, 'second'))).toEqual([])
    expect(t.update(update({ rawOutput: 'OUTPUT_MARK' }, 'third'))).toEqual([])
    expect(calls(t.boundary()).map((e) => e.summary.status)).toEqual(['unknown', 'unknown'])
  })

  it('审批先到可预留编号，审批无论多少次都不创建行', () => {
    const t = new Translator()
    const ask = () => t.approval({ toolCall: { toolCallId: 'call' }, options: [] })
    const first = ask()
    expect(first.events).toEqual([])
    expect(first.callKey).toMatch(/\S/)
    expect(ask().callKey).toBe(first.callKey)
    expect(current(t.update(command))).toMatchObject({ first: true, callKey: first.callKey })
    expect(ask().callKey).toBe(first.callKey)
    expect(current(t.boundary()).summary.status).toBe('unknown')
    expect(ask().callKey).not.toBe(first.callKey)
    expect(t.boundary()).toEqual([])
  })

  it('迟到证据只给原未知行，不切新回合的文字，也不改已知结果', () => {
    const t = new Translator()
    t.begin(active)
    const original = current(t.update(command))
    t.boundary()
    t.begin({ ...active, executionId: 'next', scopeId: 'next' })
    t.update({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'new',
      content: { type: 'text', text: 'x' },
    })
    expect(t.update(exit(7))).toMatchObject([
      {
        late: true,
        first: false,
        executionId: 'execution',
        callKey: original.callKey,
        summary: { status: 'failed' },
      },
    ])
    expect(t.update(exit(7))).toEqual([])
    expect(t.update(exit(0))).toMatchObject([
      {
        late: true,
        first: false,
        executionId: 'execution',
        callKey: original.callKey,
        summary: { status: 'failed' },
        ref: { state: 'conflict' },
      },
    ])
    expect(t.update(exit(0))).toEqual([])
    expect(t.boundary()).toEqual([{ type: 'message_done', messageId: 'new' }])
    t.begin({ ...active, executionId: 'last', scopeId: 'last' })
    const next = current(t.update(command))
    expect(next.callKey).not.toBe(original.callKey)
    expect(current(t.update(exit(0)))).toMatchObject({
      callKey: next.callKey,
      summary: { status: 'succeeded' },
    })
  })

  it('明确失败后收到相反的迟到结果只报告一次冲突，不改首值', () => {
    const t = new Translator()
    t.update(command)
    const before = current(t.update(exit(7)))
    t.boundary()
    expect(t.late(exit(7))).toEqual([])
    expect(t.late(exit(0))).toMatchObject([
      {
        first: false,
        late: true,
        callKey: before.callKey,
        summary: before.summary,
        ref: { state: 'conflict', bindingVersion: before.ref.bindingVersion + 1 },
      },
    ])
    expect(t.late(exit(0))).toEqual([])
    expect(t.late(exit(7))).toEqual([])
  })

  it('迟到缓存淘汰只影响可能重复的编号，新编号仍接受独立结束通知', () => {
    const t = new Translator()
    const done = (id: string, code: number) => ({ ...exit(code, id), toolCallId: id })
    for (let i = 0; i < 1025; i++) {
      const id = 'old-' + i
      t.update({ ...command, toolCallId: id })
      t.update(done(id, 0))
    }
    t.boundary()
    t.begin(active)
    expect(t.update(done('old-0', 7))).toEqual([])
    const reserved = t.approval({ toolCall: { toolCallId: 'fresh', kind: 'execute' }, options: [] })
    expect(reserved.callKey).toBeDefined()
    expect(t.update(done('fresh', 7))).toMatchObject([
      { first: true, callKey: reserved.callKey, summary: { status: 'failed' } },
    ])
    expect(t.update(done('fresh-two', 0))).toMatchObject([
      { first: true, summary: { status: 'succeeded' } },
    ])
  })

  it('同一路径的不同结构化改动各占一行，两项都不能取详情', () => {
    const t = new Translator()
    const edit = (newText: string) =>
      start({
        kind: 'edit',
        locations: [{ path: '/work/a' }],
        content: [
          { type: 'diff', path: '/work/a', oldText: '', newText, _meta: { kind: 'update' } },
        ],
      })
    const done = update({ kind: 'edit', status: 'completed' })
    const first = current(t.update(edit('A_MARK')))
    t.update(done)
    const second = t.update(edit('B_MARK'))
    expect(second).toMatchObject([
      {
        first: false,
        callKey: first.callKey,
        ref: { state: 'conflict' },
        summary: { status: 'succeeded' },
      },
      { first: true, ref: { state: 'conflict' }, summary: { status: 'running' } },
    ])
    const retry = current(second)
    expect(retry.callKey).not.toBe(first.callKey)
    const end = t.update(done)
    expect(end).toMatchObject([
      { callKey: retry.callKey, ref: { state: 'conflict' }, summary: { status: 'succeeded' } },
    ])
    expect(JSON.stringify([first, second, end])).not.toContain('_MARK')
  })

  it('标题、输出、未知字段变化不证明相同编辑再次执行', () => {
    const t = new Translator()
    const edit = (label: string) =>
      start({
        kind: 'edit',
        title: label,
        locations: [{ path: '/work/a' }],
        content: [
          {
            type: 'diff',
            path: '/work/a',
            oldText: '',
            newText: 'x',
            label,
            _meta: { kind: 'update' },
          },
          { type: 'content', content: { type: 'text', text: label } },
        ],
      })
    const first = current(t.update(edit('a')))
    t.update(update({ kind: 'edit', status: 'completed' }))
    expect(t.update(edit('b'))).toMatchObject([
      { first: false, callKey: first.callKey, ref: { state: 'conflict' } },
      { type: 'tool_gap' },
    ])
  })

  it('同号的编辑审批与命令不混用输入或调用编号，审批仍能独立显示选项', () => {
    const t = new Translator()
    const request = {
      toolCall: { toolCallId: 'call', kind: 'edit', locations: [{ path: '/work/b' }] },
      options: [{ kind: 'allow_once', optionId: 'yes' }],
    }
    const first = current(t.update(command))
    const approval = t.approval(request)
    expect(approval.shown).toEqual({
      toolKind: 'edit',
      title: '',
      detail: { paths: ['/work/b'] },
      options: [{ kind: 'allow_once', optionId: 'yes', label: 'yes' }],
    })
    expect(approval.callKey).toBeUndefined()
    const commandApproval = t.approval({ toolCall: { toolCallId: 'call', kind: 'execute' } })
    expect(commandApproval.callKey).toBe(first.callKey)
    expect(commandApproval.shown?.detail.command).toBe('INPUT_MARK')
  })

  it('先到的编辑审批预留键不能给同号命令，反向也不能混用', () => {
    const edit = start({ kind: 'edit', locations: [{ path: '/work/b' }] })
    for (const [kind, notification] of [
      ['edit', command],
      ['execute', edit],
    ] as const) {
      const t = new Translator()
      const reserved = t.approval({ toolCall: { toolCallId: 'call', kind } })
      expect(reserved.callKey).toBeDefined()
      const next = current(t.update(notification))
      expect(next.callKey).not.toBe(reserved.callKey)
      const approval = t.approval({ toolCall: { toolCallId: 'call', kind } })
      expect(approval.callKey).toBeUndefined()
      expect(approval.shown?.detail).toEqual({})
    }
  })

  it('命令审批省略类型而带命令输入，不能借用同号编辑的文件', () => {
    const t = new Translator()
    t.update(start({ kind: 'edit', locations: [{ path: '/work/a' }] }))
    const approval = t.approval({
      toolCall: { toolCallId: 'call', rawInput: { command: 'execute' } },
    })
    expect(approval.shown?.detail).toEqual({ command: 'execute' })
    expect(approval.callKey).toBeUndefined()
  })

  it('通用 execute 审批仍兼容 MCP 和 read 的实际首报和预留', () => {
    for (const note of [
      start({ kind: 'read', locations: [{ path: '/work/a' }] }),
      start({ _meta: { is_mcp_tool_call: true }, rawInput: { server: 'server', tool: 'sample' } }),
    ]) {
      const t = new Translator()
      const ask = () => t.approval({ toolCall: { toolCallId: 'call', kind: 'execute' } })
      const reserved = ask().callKey
      expect(reserved).toBeDefined()
      expect(current(t.update(note)).callKey).toBe(reserved)
      expect(ask().callKey).toBe(reserved)
      expect(ask().shown?.detail).not.toEqual({})
    }
  })

  it('未结束的旧行与本轮重号，不能擅自判定结束通知归属', () => {
    const t = new Translator()
    t.begin(active)
    const old = current(t.update(command))
    t.boundary()
    t.begin({ ...active, executionId: 'another', scopeId: 'another' })
    const again = current(t.update(command))
    expect(again.callKey).not.toBe(old.callKey)
    const events = [...t.update(exit(0)), ...t.boundary()]
    expect(calls(events).some((e) => e.summary.status === 'succeeded')).toBe(false)
    expect(current(events)).toMatchObject({
      callKey: again.callKey,
      summary: { status: 'unknown' },
    })
  })

  it('重放不得用缺省字段或矛盾终态改写已核实结果，不能从别的会话借同号', () => {
    const t = new Translator()
    t.begin(active)
    t.update(command)
    const before = current(t.update(exit(7)))
    const replay = new Translator()
    replay.begin({ ...active, replayed: true }, [before])
    expect(current(replay.update(exit(0)))).toMatchObject({
      callKey: before.callKey,
      summary: { status: 'failed' },
      ref: { state: 'conflict' },
    })
    const foreign = new Translator()
    foreign.begin({ ...active, threadId: 'other', replayed: true }, [before])
    expect(current(foreign.update(exit(0))).callKey).not.toBe(before.callKey)
  })
})

describe('动作和结果只用结构化证据', () => {
  it.each([
    [
      start({
        kind: 'other',
        rawInput: {
          senderThreadId: 'x',
          receiverThreadIds: ['y'],
          prompt: 'job',
          agentsStates: {},
        },
      }),
      'delegate',
    ],
    [start({ kind: 'other', name: 'spawn_agent' }), 'delegate'],
    ...[null, '', '  '].map(
      (prompt) =>
        [
          start({
            kind: 'other',
            title: 'Spawn agent',
            rawInput: {
              senderThreadId: 'x',
              receiverThreadIds: ['y'],
              agentsStates: {},
              prompt,
              model: null,
              reasoningEffort: null,
              status: 'inProgress',
            },
          }),
          'other',
        ] as const,
    ),
    [start({ kind: 'other', name: 'wait_agent' }), 'wait'],
    [start({ kind: 'other', rawInput: { durationMs: 1000 } }), 'wait'],
    [start({ kind: 'search', rawInput: { query: 'QUERY_MARK' } }), 'search'],
    [start({ kind: 'execute', rawInput: { arguments: { command: 'git status' } } }), 'other'],
    [start({ kind: 'other', title: 'git status' }), 'other'],
    [
      start({ kind: 'read', name: 'view_image', locations: [{ path: '/work/cat' }] }),
      'other',
      'view_image',
    ],
    [start({ kind: 'read', title: 'Read file !' }), 'run_command'],
    [start({ rawInput: { command: ['git', 'status'] } }), 'git_status', undefined, 'git status'],
    [start({ rawInput: { command: ['pnpm', 'test'] } }), 'run_test', 'pnpm_test', 'pnpm test'],
    [
      start({ rawInput: { command: 'git status | tee x' } }),
      'run_command',
      undefined,
      'git status | tee x',
    ],
    [
      start({ rawInput: { command: ['sh', '-c', 'pnpm test && true'] } }),
      'run_command',
      undefined,
      "sh -c 'pnpm test && true'",
    ],
    [
      start({ rawInput: { command: 'cat a' }, locations: [{ path: 'a' }] }),
      'run_command',
      undefined,
      'cat a',
    ],
    [start({ kind: 'future' }), 'other'],
  ] as const)('动作 %s', (note, action, hint?: string, preview?: string) => {
    const row = current(new Translator().update(note))
    expect(row.summary).toStrictEqual({
      action,
      ...(hint && { hint }),
      ...(preview && { preview }),
      status: 'running',
      history: 'unknown',
      runtime: 'unknown',
    })
  })

  it('MCP 标记优先于 execute 和命令形状，失败看单独的错误或结果字段', () => {
    for (const output of [
      { error: { message: 'ERROR_MARK' } },
      { result: { isError: true } },
      {
        result: { content: [{ type: 'text', text: 'FAIL_MARK' }], structuredContent: null },
        error: null,
      },
      { result: { isError: false } },
    ]) {
      const t = new Translator()
      const before = t.update(
        start({
          _meta: { is_mcp_tool_call: true },
          rawInput: {
            server: 'sample',
            tool: 'lookup',
            arguments: {},
            command: 'INPUT_MARK',
          },
        }),
      )
      const succeeded = output.result?.isError === false
      const after = t.update(
        update({ status: succeeded ? 'completed' : 'failed', rawOutput: output }),
      )
      expect(current(before)).toMatchObject({
        summary: { action: 'external', preview: 'sample: lookup' },
        ref: { itemType: 'mcpToolCall' },
      })
      expect(current(after).summary.status).toBe(succeeded ? 'succeeded' : 'failed')
      expect(JSON.stringify([...before, ...after])).not.toContain('_MARK')
    }
  })

  it.each([
    start({ kind: 'think' }),
    start({ kind: 'switch_mode' }),
    start({}, 'guardian_assessment:test'),
    start({}, 'mcp_startup.server.test'),
    start({
      kind: 'other',
      rawInput: { agentThreadId: 's', agentPath: '/a', activityKind: 'started' },
    }),
    update({ status: 'completed' }, 'plan-review:test'),
    { sessionUpdate: 'retry', toolCallId: 'connection' },
  ])('系统、子任务状态或审批答复不占工具行 %s', (note) => {
    expect(new Translator().update(note)).toEqual([])
  })

  it.each([
    exit(null),
    exit(-1),
    exit(7, 'foreign'),
    exit(0, 'foreign'),
    update({ status: 'failed' }),
  ])('不可靠的结果留到回合结束，仍无证据显示未知 %s', (note) => {
    const t = new Translator()
    t.update(command)
    expect(t.update(note)).toEqual([])
    expect(current(t.turnEnd({ response: { stopReason: 'cancelled' } })).summary.status).toBe(
      'unknown',
    )
  })

  it.each(['read', 'search'])('重放 %s 失败状态只在首报，后续无终端退出码确认失败', (kind) => {
    const t = new Translator()
    t.begin({ ...active, replayed: true })
    const first = current(
      t.update(
        start({ kind, name: 'exec_command', status: 'failed', locations: [{ path: '/work/a' }] }),
      ),
    )
    const result = update({ rawOutput: { exit_code: 7 } })
    expect(t.update(result)).toMatchObject([
      {
        first: false,
        replayed: true,
        callKey: first.callKey,
        summary: { status: 'failed' },
        ref: { itemType: 'commandExecution' },
      },
    ])
    expect(t.update(result)).toEqual([])
    expect(t.boundary()).toEqual([])
  })

  it.each([
    update({ rawOutput: { exit_code: -1 } }),
    update({ rawOutput: { exit_code: null } }),
    update({ rawOutput: { exit_code: 0 } }),
    { ...exit(7, 'wrong'), rawOutput: { exit_code: 7 } },
    update({
      _meta: { terminal_exit: { terminal_id: 'call', exit_code: 7, signal: 'SIGKILL' } },
      rawOutput: { exit_code: 7 },
    }),
  ])('重放无终端读取不能拿含义不明的退出或错号、强关补判 %s', (result) => {
    const t = new Translator()
    t.begin({ ...active, replayed: true })
    t.update(
      start({
        kind: 'read',
        name: 'exec_command',
        status: 'failed',
        locations: [{ path: '/work/a' }],
      }),
    )
    expect(current([...t.update(result), ...t.boundary()]).summary.status).toBe('unknown')
  })

  it('从错误终端收到迟到报告后，不靠无终端输出补判', () => {
    const t = new Translator()
    t.update(
      start({
        kind: 'read',
        name: 'exec_command',
        status: 'failed',
        locations: [{ path: '/work/a' }],
      }),
    )
    expect(current(t.boundary()).summary.status).toBe('unknown')
    expect(t.late(exit(7, 'wrong'))).toEqual([])
    expect(t.late(update({ rawOutput: { exit_code: 7 } }))).toEqual([])
  })

  it('已经报告过终端的命令，不能靠后续无终端输出覆盖强关', () => {
    const t = new Translator()
    t.begin({ ...active, replayed: true })
    t.update(
      start({
        kind: 'execute',
        name: 'exec_command',
        status: 'failed',
        _meta: { terminal_info: { terminal_id: 'call' } },
      }),
    )
    t.update(exit(-1))
    expect(t.update(update({ rawOutput: { exit_code: 7 } }))).toEqual([])
    expect(current(t.boundary()).summary.status).toBe('unknown')
  })

  it('有本次取消请求且正是本次终端才认取消；明确失败不被覆盖', () => {
    const t = new Translator()
    t.update(command)
    t.cancelling()
    expect(current(t.update(exit(-1))).summary.status).toBe('cancelled')
    const other = new Translator()
    other.update(command)
    other.cancelling()
    expect(current(other.update(exit(7))).summary.status).toBe('failed')
  })

  it('标题、首行以外的命令、输出、未知字段和非法原生标识不得穿过驱动，审批独立可见', () => {
    const t = new Translator()
    const notes = [
      start({ rawInput: { command: 'sample\nINPUT_MARK' }, unknown: 'FIELD_MARK' }),
      update({
        title: 'SECOND_MARK',
        rawOutput: 'OUTPUT_MARK',
        _meta: { terminal_output_delta: { data: 'MORE_MARK' } },
      }),
    ]
    const events = notes.flatMap((n) => t.update(n))
    expect(current(events).summary.preview).toBe('sample…')
    expect(t.approval({ toolCall: { toolCallId: 'call' } }).shown).toMatchObject({
      title: 'SECOND_MARK',
      detail: { command: 'sample\nINPUT_MARK' },
    })
    for (const bad of ['call\0_MARK', '/path_MARK', 'x'.repeat(150) + '_MARK']) {
      const row = current(t.update(start({}, bad)))
      expect(row.ref.state).toBe('unavailable')
      expect(row.ref).not.toHaveProperty('itemId')
      events.push(row)
    }
    expect(JSON.stringify(events)).not.toContain('_MARK')
    for (const { callKey, summary, ref } of calls(events)) {
      expect(
        isDurableRecord({
          kind: 'tool_call',
          turnId: 'turn',
          seq: 1,
          at: '2026-12-31T01:00:00.000Z',
          eventId: 'event',
          body: { callKey, summary, ref },
        }),
      ).toBe(true)
    }
  })
})

describe('文件范围', () => {
  let root: string
  let project: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tool-tracker-'))
    project = join(root, 'project')
    for (const folder of [join(project, 'a'), join(project, 'b'), join(root, 'project-other')]) {
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'file'), '')
    }
    await symlink(join(root, 'project-other'), join(project, 'outside'))
    await symlink(join(root, 'absent'), join(project, 'dangling'))
  })
  afterEach(async () => rm(root, { recursive: true, force: true }))

  const read = (path: string, cwd?: string) =>
    start({ kind: 'read', locations: [{ path }], ...(cwd && { rawInput: { cwd } }) })
  const diff = (path: string, kind = 'update') => ({
    type: 'diff',
    path,
    newText: 'NEW_MARK',
    oldText: 'OLD_MARK',
    _meta: { kind },
  })
  const edit = (content: ReturnType<typeof diff>[], paths = content.map((c) => c.path)) =>
    start({ kind: 'edit', content, locations: paths.map((path) => ({ path })) })

  async function tracked(note: object, replayed = false, finish: object = {}) {
    const events: DriverEvent[] = []
    const t = new Translator(project, (e) => events.push(e))
    t.begin({ ...active, ...(replayed && { replayed: true as const }) })
    events.push(...t.update(note))
    await t.targetsChecked()
    events.push(...t.update(update({ status: 'completed', ...finish })))
    await t.targetsChecked()
    expect(JSON.stringify(events)).not.toContain('_MARK')
    return current(events).summary
  }

  it('首报的绝对位置或有工作目录的相对位置能分辨同名文件，末条没有位置也保留', async () => {
    expect(await tracked(read(join(project, 'a/file')))).toMatchObject({
      action: 'read_file',
      path: 'a/file',
    })
    expect(await tracked(read('file', join(project, 'b')))).toMatchObject({
      action: 'read_file',
      path: 'b/file',
    })
    const location = join(project, 'a/file')
    expect(await tracked(edit([diff(location)]))).toMatchObject({
      action: 'change_file',
      path: 'a/file',
    })
    expect(await tracked(read(location), true)).not.toHaveProperty('path')
    expect(await tracked(edit([diff(location)]), true)).not.toHaveProperty('path')
  })

  it('带原命令的单文件读取仍只显示已核实的项目内相对路径', async () => {
    const request = (cwd: string) => ({
      ...read('file'),
      rawInput: { commandAction: 'read', command: 'head -n 1 file', cwd },
    })
    const local = await tracked(request(join(project, 'b')))
    expect(local).toMatchObject({ action: 'read_file', path: 'b/file' })
    expect(local).not.toHaveProperty('preview')
    const linked = await tracked(request(join(project, 'outside')))
    expect(linked).toMatchObject({ action: 'read_file', fileCount: 1 })
    expect(linked).not.toHaveProperty('path')
    expect(linked).not.toHaveProperty('preview')
  })

  it('拒绝无工作目录、上级、同名前缀、借链接越界或非法的路径，不能洗成另一个文件', async () => {
    const known = join(project, 'a/file')
    for (const path of [
      'a/file',
      join(root, 'project-other/file'),
      join(project, 'outside/file'),
      project + '/a/../a/file',
      project + '/a//file',
      known + '\0',
      known + '\n',
      known + '\u202e',
      known + '\ud800',
      known + '\\x',
      known + ':x',
    ]) {
      const summary = await tracked(read(path))
      expect(summary).not.toHaveProperty('path')
    }
    expect(await tracked(read(join(project, 'a')))).not.toHaveProperty('path')
    expect(await tracked(edit([diff(join(project, 'dangling'), 'add')]))).not.toHaveProperty('path')
    expect(await tracked(edit([diff(join(project, 'outside/new'), 'add')]))).not.toHaveProperty(
      'path',
    )
  })

  it('新建时核实父目录，删除保留删除前证据，不能用当前文件反推历史', async () => {
    const path = join(project, 'a/file')
    expect(await tracked(edit([diff(join(project, 'a/new'), 'add')]))).toMatchObject({
      path: 'a/new',
    })
    expect(await tracked(edit([diff(join(project, 'missing/new'), 'add')]))).not.toHaveProperty(
      'path',
    )
    const t = new Translator(project, () => {})
    t.update(edit([diff(path, 'delete')]))
    await t.targetsChecked()
    await rm(path)
    expect(current(t.update(update({ status: 'completed' }))).summary.path).toBe('a/file')
    expect(await tracked(edit([diff(path, 'delete')]))).not.toHaveProperty('path')
  })

  it('UTF-8 长度 512 可用，超过后省去整条', async () => {
    const dir = '中'.repeat(84)
    await mkdir(join(project, dir, dir), { recursive: true })
    for (const file of ['abcdef', 'abcdefg']) {
      const path = join(project, dir, dir, file)
      await writeFile(path, '')
      expect((await tracked(read(path))).path).toBe(
        file.length === 6 ? [dir, dir, file].join('/') : undefined,
      )
    }
  })

  it('多处改动去重，改名按一次处理，提示位置不代表单个目标', async () => {
    const a = join(project, 'a/file'),
      b = join(project, 'b/file'),
      c = join(project, 'c')
    const multi = await tracked(edit([diff(a), diff(a), diff(b), diff(c, 'add')]))
    expect(multi).toMatchObject({ fileCount: 3 })
    expect(multi).not.toHaveProperty('path')
    const move = await tracked(edit([{ ...diff(c), oldText: '', newText: '' }], [a, c]))
    expect(move).toMatchObject({ fileCount: 1 })
    expect(move).not.toHaveProperty('path')
    const hint = await tracked(start({ kind: 'edit' }), false, { locations: [{ path: a }] })
    expect(hint).not.toHaveProperty('path')
    expect(hint).not.toHaveProperty('fileCount')
  })
})

it('审批预留键只用一次，重号重试不能复用', () => {
  const t = new Translator()
  const reserved = t.approval({ toolCall: { toolCallId: 'call' } }).callKey!
  t.update(command)
  t.update(exit(7))
  const later = current(t.update(start({ rawInput: { command: 'retry' } })))
  expect(later.callKey).not.toBe(reserved)
  expect(later.ref.state).toBe('conflict')
})

it('只有结构化文件目标的读取仍能确认不同输入，进度不生成第二项', () => {
  const t = new Translator()
  const read = (path: string) => start({ kind: 'read', locations: [{ path }] })
  const first = current(t.update(read('/one')))
  expect(t.update(update({ locations: [{ path: '/one' }] }))).toEqual([])
  t.update(update({ rawOutput: { exit_code: 0 }, status: 'completed' }))
  const second = current(t.update(read('/two')))
  expect(second.callKey).not.toBe(first.callKey)
  expect(second.ref.state).toBe('conflict')
})

it('占位首报后补充命令和终端证据仍能识别动作，MCP 首报有缺字段也不能当作命令', () => {
  const t = new Translator()
  const first = current(t.update(start()))
  expect(first.summary.action).toBe('other')
  const actual = current(t.update(update({ kind: 'execute', rawInput: { command: 'private' } })))
  expect(actual).toMatchObject({
    first: false,
    callKey: first.callKey,
    summary: { action: 'run_command' },
    ref: { itemType: 'commandExecution' },
  })
  const mcp = new Translator()
  mcp.update(start())
  const end = current(
    mcp.update(
      update({
        status: 'failed',
        _meta: { is_mcp_tool_call: true },
        rawOutput: { error: { message: 'private' } },
      }),
    ),
  )
  expect(end).toMatchObject({
    summary: { action: 'external', status: 'failed' },
    ref: { itemType: 'mcpToolCall' },
  })
})

it('无终端的读取使用自身退出码。仅收到结构化结果也能确认一行', () => {
  const t = new Translator()
  const row = current(t.update(update({ status: 'failed', rawOutput: { exit_code: 7 } })))
  expect(row).toMatchObject({
    first: true,
    summary: { status: 'failed' },
    ref: { itemType: 'commandExecution' },
  })
})

it('多文件列表后来扩充，先前单个文件不能外泄，也不凭单个更新推断数量', async () => {
  const root = await mkdtemp(join(tmpdir(), 'changes-'))
  try {
    const t = new Translator(root)
    await writeFile(join(root, 'one'), '')
    const paths = ['one', 'two'].map((p) => ({ path: join(root, p) }))
    const first = current(t.update(start({ kind: 'edit', locations: paths.slice(0, 1) })))
    expect(first.summary.path).toBeUndefined()
    await t.targetsChecked()
    const end = current(t.update(update({ kind: 'edit', status: 'completed', locations: paths })))
    expect(end.summary.path).toBeUndefined()
    expect(end.summary.fileCount).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('只收到能单独核实身份的结束报告也记一行，含义不明的失败留到回合收尾', () => {
  const t = new Translator()
  const failed = current(
    t.update(
      update({
        kind: 'execute',
        status: 'failed',
        _meta: { is_mcp_tool_call: true },
        rawInput: { server: 'srv', tool: 'sample' },
      }),
    ),
  )
  expect(failed).toMatchObject({
    first: true,
    summary: { action: 'external' },
    ref: { itemType: 'mcpToolCall' },
  })
  expect(current(t.boundary())).toMatchObject({
    callKey: failed.callKey,
    summary: { status: 'unknown' },
  })
  expect(
    current(t.update(update({ kind: 'other', name: 'wait_agent', status: 'completed' }, 'wait'))),
  ).toMatchObject({ summary: { action: 'wait', status: 'succeeded' } })
})

it('同一工作目录下的不同文件能区分；不能用目录字段代替工具输入', () => {
  const t = new Translator()
  const note = (path: string) =>
    start({ kind: 'read', rawInput: { cwd: '/work' }, locations: [{ path }] })
  const first = current(t.update(note('one')))
  t.update(update({ status: 'completed', rawOutput: { exit_code: 0 } }))
  const second = current(t.update(note('two')))
  expect(second.callKey).not.toBe(first.callKey)
})

it('带有终端信号或主动取消了多个工具时，不用负退出码推断特定调用已取消', () => {
  const t = new Translator()
  t.update(command)
  t.update(start({ rawInput: { command: 'second' } }, 'second'))
  t.cancelling()
  expect(t.update(exit(-1))).toEqual([])
  const fatal = { terminal_id: 'second', exit_code: 7, signal: 'SIGKILL' }
  expect(t.update(update({ status: 'failed', _meta: { terminal_exit: fatal } }, 'second'))).toEqual(
    [],
  )
  expect(calls(t.boundary()).map((e) => e.summary.status)).toEqual(['unknown', 'unknown'])
})

it('迟到结果不仅要核对编号，还要核对已知调用类型', () => {
  const t = new Translator()
  t.update(command)
  t.boundary()
  expect(
    t.late(
      update({ _meta: { is_mcp_tool_call: true }, rawOutput: { result: {} }, status: 'completed' }),
    ),
  ).toEqual([])
  expect(current(t.late(exit(7)))).toMatchObject({ late: true, summary: { status: 'failed' } })
})
const rawExit = (exit_code: number) =>
  update({ status: exit_code === 0 ? 'completed' : 'failed', rawOutput: { exit_code } })

describe('重号命令只收到一次开始和两个结束', () => {
  it.each([
    [update(terminal(0)), rawExit(7), 'succeeded'],
    [update(terminal(7)), update({ rawOutput: { exit_code: 7 } }), 'failed'],
    [exit(7), rawExit(0), 'failed'],
    [exit(0), rawExit(7), 'succeeded'],
    [exit(0), rawExit(0), 'succeeded'],
    [exit(0), update({ rawOutput: { exit_code: 0 } }), 'succeeded'],
    [rawExit(0), update({ rawOutput: { exit_code: 0 } }), 'succeeded'],
    [exit(7), update({ rawOutput: { exit_code: 0 } }), 'failed'],
    [rawExit(7), exit(7), 'failed'],
    [exit(7), exit(8), 'failed'],
    [rawExit(8), rawExit(7), 'failed'],
    [exit(-1), rawExit(7), 'cancelled'],
    [exit(-1), update({ rawOutput: { exit_code: 7 } }), 'cancelled'],
    [exit(7), exit(-1), 'failed'],
  ] as const)('保留首次结论，只撤销一次且标记缺口 %#', (first, next, status) => {
    const t = new Translator()
    t.begin(active)
    t.update(command)
    t.cancelling()
    const before = current(t.update(first))
    expect(t.update(first)).toEqual([])
    expect(t.update(next)).toMatchObject([
      {
        callKey: before.callKey,
        first: false,
        summary: { status },
        ref: { state: 'conflict', bindingVersion: before.ref.bindingVersion + 1 },
      },
      { type: 'tool_gap', executionId: active.executionId },
    ])
    expect(t.update(next)).toEqual([])
    expect(t.boundary()).toEqual([])
  })

  it('首次读取只有失败状态，分开发来的退出码也要用于核对后续同号终端', () => {
    const t = new Translator()
    t.begin(active)
    t.update(start({ kind: 'read', status: 'failed' }))
    const result = update({ rawOutput: { exit_code: 7 } })
    const before = current(t.update(result))
    expect(before.summary.status).toBe('failed')
    expect(t.update(result)).toEqual([])
    expect(t.update(exit(7))).toMatchObject([
      { callKey: before.callKey, summary: { status: 'failed' }, ref: { state: 'conflict' } },
      { type: 'tool_gap', executionId: active.executionId },
    ])
  })

  it('首次终端退出省略状态，回合结束后仍须撤销与之冲突的引用', () => {
    const t = new Translator()
    t.update(command)
    const before = current(t.update(update(terminal(0))))
    t.boundary()
    expect(current(t.late(rawExit(7)))).toMatchObject({
      callKey: before.callKey,
      summary: { status: 'succeeded' },
      ref: { state: 'conflict' },
    })
  })

  it.each([true, false])('迟到冲突也要撤销历史查询，已关闭回合 %s', (closed) => {
    const t = new Translator()
    t.update(command)
    const before = current(t.update(exit(7)))
    if (closed) t.boundary()
    expect(t.late(exit(7))).toEqual([])
    expect(t.late(rawExit(0))).toMatchObject([
      {
        countUncertain: true,
        callKey: before.callKey,
        summary: { status: 'failed' },
        ref: { state: 'conflict' },
      },
    ])
    expect(t.late(rawExit(0))).toEqual([])
  })

  it('不把缺少本次终端证据的信号或未确认的退出当作第二次执行', () => {
    const t = new Translator()
    t.update(command)
    t.update(exit(7))
    for (const note of [
      exit(0, 'other'),
      exit(null),
      update({ rawOutput: { exit_code: null } }),
      update({
        status: 'failed',
        _meta: { terminal_exit: { terminal_id: 'call', signal: 'SIGKILL', exit_code: 9 } },
      }),
    ])
      expect(t.update(note)).toEqual([])
  })
})
