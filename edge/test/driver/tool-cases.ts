// 一次产品请求。执行者只拿 input，独立核对时才使用 expected。
// 目录从新到旧。history 按查询的回合给出原样应答，故意允许错号、漏项和多项。
import type { RequestPermissionRequest, SessionNotification } from '@agentclientprotocol/sdk'
import { expect } from 'vitest'

type Decision = 'approved' | 'rejected' | 'expired'
type Status = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'
type Page = { revision: string; turns: string[] }
type Step =
  | SessionNotification
  | { approvalId: string; request: RequestPermissionRequest }
  | { approvalId: string; answer: Decision }
  | { at: 'first' | 'approval' | 'end'; pages: Page[]; exclusive?: false }
  | { replay: SessionNotification[] }

type Entry = {
  threadId: string
  turnId: string
  id: string
  type: string
  marker: string
  deferred?: boolean
}

export type ToolInput = {
  threadId: string
  before: string | null // 已有会话，null 表示未取得旧边界
  steps: Step[]
  history: Record<string, Entry[]>
  mode?: 'legacy'
  stop?: 'cancelled' | 'closed'
}

type Row = { callKey: string; toolCallId: string; status: Status }
type Read = { callKey: string; threadId: string; turnId: string; id: string; type: string }

export type ToolObservation = {
  rows: Row[]
  keysBeforeReplay?: string[]
  approvals: { approvalId: string; decision: Decision; callKey?: string }[]
  messages: { afterRows: number; text: string }[]
  reads: Read[]
  visibleDetails: (Read & { marker: string })[]
}

// 行号从 1 开始，只用来指明关联。每行按出现次序各点一次，记录实际发出的逐条读取。
type Expected = {
  rows: [toolCallId: string, status: Status][]
  approvals?: [approvalId: string, decision: Decision, row: number | null][]
  messages?: [afterRows: number, text: string][]
  reads?: [row: number, turnId: string][]
  details?: [row: number, turnId: string, marker: string][]
}

export type ToolCase = { name: string; input: ToolInput; expected: Expected }

export function expectToolCase({ name, input, expected }: ToolCase, actual: ToolObservation) {
  const { rows, approvals, messages, reads, visibleDetails } = actual
  const keys = rows.map((row) => row.callKey)
  const rowOf = (key: string) => keys.indexOf(key) + 1
  expect(rows, name + ' · 行数').toHaveLength(expected.rows.length)
  for (const key of keys) expect(key, name + ' · 调用编号').toMatch(/\S/)
  expect(new Set(keys).size, name + ' · 编号唯一').toBe(rows.length)
  expect(
    rows.map((r) => [r.toolCallId, r.status]),
    name + ' · 顺序和状态',
  ).toStrictEqual(expected.rows)
  expect(
    approvals.map((a) => [
      a.approvalId,
      a.decision,
      a.callKey === undefined ? null : rowOf(a.callKey),
    ]),
    name + ' · 审批',
  ).toStrictEqual(expected.approvals ?? [])
  expect(
    messages.map((m) => [m.afterRows, m.text]),
    name + ' · 文字',
  ).toStrictEqual(expected.messages ?? [])
  const details = expected.details ?? []
  expect(visibleDetails, name + ' · 可见详情').toHaveLength(details.length)
  // 全部可读样本均为 Codex 的命令或读取文件。查询目标和实际放行的结果分别核对。
  const ref = (row: number, turnId: string): Read => ({
    callKey: keys[row - 1]!,
    threadId: 'thread_test',
    turnId,
    id: expected.rows[row - 1]![0],
    type: 'commandExecution',
  })
  expect(visibleDetails, name + ' · 回看归属').toStrictEqual(
    details.map(([row, turn, marker]) => ({ ...ref(row, turn), marker })),
  )
  const targets = expected.reads ?? details.map(([row, turn]) => [row, turn] as const)
  expect(reads, name + ' · 查询目标').toStrictEqual(targets.map(([row, turn]) => ref(row, turn)))
  if (input.steps.some((step) => 'replay' in step)) {
    expect(actual.keysBeforeReplay, name + ' · 重放前后编号').toStrictEqual(keys)
  }
}

const notify = (
  update: SessionNotification['update'],
  sessionId = 'thread_test',
): SessionNotification => ({ sessionId, update })
const start = (
  toolCallId = 'call_test',
  command = 'cat fixture',
  kind: 'execute' | 'read' = 'execute',
) =>
  notify({
    sessionUpdate: 'tool_call',
    toolCallId,
    kind,
    title: '测试操作',
    status: 'in_progress',
    rawInput: { command },
  })
const exit = (code: number, toolCallId = 'call_test', terminalId = toolCallId) =>
  notify({
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: code === 0 ? 'completed' : 'failed',
    _meta: { terminal_exit: { terminal_id: terminalId, exit_code: code, signal: null } },
  })
const chunk = (text: string) =>
  notify({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'message_test',
    content: { type: 'text', text },
  })
const missing = notify({ sessionUpdate: 'tool_call_update', toolCallId: 'call_test' })
const plan: Step = {
  approvalId: 'approval_plan',
  request: {
    sessionId: 'thread_test',
    toolCall: { kind: 'switch_mode', status: 'pending', toolCallId: 'plan-review:test' },
    options: [
      { kind: 'allow_once', optionId: 'implement_plan', name: '实施' },
      { kind: 'reject_once', optionId: 'revise_plan', name: '修改' },
    ],
  },
}
const answer = (decision: Decision): Step => ({ approvalId: 'approval_plan', answer: decision })
const answered = notify({
  sessionUpdate: 'tool_call_update',
  toolCallId: 'plan-review:test',
  status: 'completed',
})
const page = (...turns: string[]): Page => ({ turns, revision: 'rev_test' })
const first = page('turn_1', 'turn_0')
const second = page('turn_2', 'turn_1', 'turn_0')
const replaced: Step = { at: 'end', pages: [page('turn_2', 'turn_0')] }
const saved: Step = { at: 'approval', pages: [first] }
const end: Step = { at: 'end', pages: [first] }
const entry = (turnId: string, marker: string): Entry => ({
  threadId: 'thread_test',
  turnId,
  id: 'call_test',
  type: 'commandExecution',
  marker,
})
const old = entry('turn_1', '计划前')
const recent = entry('turn_2', '实施后')
const history = { turn_1: [old], turn_2: [recent] }
const onlyLatest = { history: { turn_2: [recent] } }
const read = [
  start('call_test', 'cat fixture', 'read'),
  notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_test',
    status: 'completed',
    rawOutput: { exit_code: 0 },
  }),
] as const

function sample(
  name: string,
  steps: Step[],
  expected: Expected,
  options: Partial<Omit<ToolInput, 'steps'>> = {},
): ToolCase {
  return {
    name,
    input: { threadId: 'thread_test', before: 'turn_0', history: {}, steps, ...options },
    expected,
  }
}

const twoReads: Expected = {
  rows: [
    ['call_test', 'succeeded'],
    ['call_test', 'succeeded'],
  ],
  approvals: [['approval_plan', 'approved', null]],
}
// 首次观察只提供执行证据。重启后能使用的边界在审批前和结束时另存。
const nextRead: Step[] = [read[0], { at: 'first', pages: [second] }, read[1]]
const approved = [...read, plan, saved, answer('approved'), answered, ...nextRead]
const replay = [
  notify({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '测试' } }),
  ...read,
  answered,
  ...read,
  missing,
]
export const planReuse = sample(
  '计划前后同号，重放只有一条用户消息',
  [...approved, { at: 'end', pages: [second] }, { replay }],
  {
    ...twoReads,
    details: [
      [1, 'turn_1', '计划前'],
      [2, 'turn_2', '实施后'],
    ],
  },
  { history },
)

export const collision = sample(
  '同一原生回合的两次执行只留下后者',
  [start(), exit(0), start('call_test', 'exit 7'), exit(7), end, { replay: [exit(7)] }],
  {
    rows: [
      ['call_test', 'succeeded'],
      ['call_test', 'failed'],
    ],
  },
  { history: { turn_1: [entry('turn_1', '仅后一次')] } },
)

const success: Expected = { rows: [['call_test', 'succeeded']] }
export const vanished = sample(
  '两个候选中旧记录消失，唯一命中也不能归给旧调用',
  [...read, { at: 'end', pages: [second] }],
  success,
  { history: { turn_1: [], turn_2: [recent] } },
)

export const duplicate = sample(
  '失败后的重复开始不切断文字，不覆盖终态',
  [start(), exit(7), chunk('上'), start(), chunk('下'), missing],
  { rows: [['call_test', 'failed']], messages: [[1, '上下']] },
)

export const terminalFirst = sample('仅有终态，缺字段更新不抹掉失败', [exit(7), missing], {
  rows: [['call_test', 'failed']],
})

export const parallel = sample(
  '并行倒序结束，文字按首次调用分段',
  [chunk('前'), start(), chunk('中'), start('call_b'), chunk('后'), exit(0, 'call_b'), exit(7)],
  {
    rows: [
      ['call_test', 'failed'],
      ['call_b', 'succeeded'],
    ],
    messages: [
      [0, '前'],
      [1, '中'],
      [2, '后'],
    ],
  },
)

const unsafeEntries: [string, Entry[]][] = [
  ['跨会话', [{ ...old, threadId: 'foreign' }]],
  ['跨回合', [recent]],
  ['条目错号', [{ ...old, id: 'call_b' }]],
  ['种类错误', [{ ...old, type: 'fileChange' }]],
  ['延后加载', [{ ...old, deferred: true }]],
  ['重复命中', [old, old]],
  ['精确目标已消失', []],
]

export const toolCases: ToolCase[] = [
  planReuse,
  collision,
  vanished,
  duplicate,
  terminalFirst,
  parallel,
  sample(
    '批准前未保存边界',
    [...read, plan, answer('approved'), answered, ...nextRead, { at: 'end', pages: [second] }],
    twoReads,
    { history },
  ),
  sample(
    '审批边界缺失且计划回合已撤回，不能把仅剩的实施回合当作计划回合',
    [...read, plan, answer('approved'), answered, ...read, replaced],
    { ...success, approvals: [['approval_plan', 'approved', null]] },
    onlyLatest,
  ),
  sample(
    '执行中见过的回合已撤回，结束时出现另一回合',
    [read[0], { at: 'first', pages: [first] }, read[1], replaced],
    success,
    onlyLatest,
  ),
  sample(
    '实施回合已撤回，同号外部回合不能替代首次所见的实施回合',
    [...approved, { at: 'end', pages: [page('turn_3', 'turn_1', 'turn_0')] }, { replay }],
    { ...twoReads, details: [[1, 'turn_1', '计划前']] },
    { history: { turn_1: [old], turn_3: [entry('turn_3', '外部结果')] } },
  ),
  ...[0, 7].map((code) =>
    sample(
      code === 0 ? '相同输入再次开始，终态冲突' : '相同输入和结果重复出现，无法排除重号',
      [start(), exit(7), start(), exit(code), end],
      { rows: [['call_test', 'failed']] },
      { history: { turn_1: [entry('turn_1', '仅剩后一次')] } },
    ),
  ),
  sample(
    '已保存计划边界，最终边界丢失',
    approved,
    {
      ...twoReads,
      details: [[1, 'turn_1', '计划前']],
    },
    { history },
  ),
  ...(['rejected', 'expired'] as const).map((decision) =>
    sample(
      decision === 'rejected' ? '拒绝计划' : '计划审批超时',
      [...read, plan, saved, answer(decision), answered, end],
      {
        ...success,
        approvals: [['approval_plan', decision, null]],
        details: [[1, 'turn_1', '计划前']],
      },
      { history },
    ),
  ),
  sample(
    '审批先到，两次请求关联同一行，拒绝本身不是执行失败',
    [
      ...['approval_a', 'approval_b'].flatMap((approvalId): Step[] => [
        {
          approvalId,
          request: {
            sessionId: 'thread_test',
            toolCall: { toolCallId: 'call_test' },
            options: [
              { kind: 'allow_once', optionId: 'allow', name: '同意' },
              { kind: 'reject_once', optionId: 'reject', name: '拒绝' },
            ],
          },
        },
        { approvalId, answer: approvalId === 'approval_a' ? 'approved' : 'rejected' },
      ]),
      start(),
    ],
    {
      rows: [['call_test', 'unknown']],
      approvals: [
        ['approval_a', 'approved', 1],
        ['approval_b', 'rejected', 1],
      ],
    },
  ),
  sample(
    '已批准但切换失败，未产生新回合',
    [...read, plan, saved, answer('approved'), answered, read[0], end],
    {
      ...success,
      approvals: [['approval_plan', 'approved', null]],
      details: [[1, 'turn_1', '计划前']],
    },
    { history },
  ),
  sample('先有终态，再来开始和缺字段重放', [exit(7), start(), { replay: [missing] }], {
    rows: [['call_test', 'failed']],
  }),
  sample('重放补回缺失的终态', [start(), { replay: [exit(7), missing] }], {
    rows: [['call_test', 'failed']],
  }),
  sample(
    '重放中冲突的终态不能覆盖原结果',
    [start(), exit(7), end, { replay: [exit(0)] }],
    {
      rows: [['call_test', 'failed']],
    },
    { history },
  ),
  sample('只有计划审批和答复', [plan, answer('rejected'), answered], {
    rows: [],
    approvals: [['approval_plan', 'rejected', null]],
  }),
  sample(
    '外层子会话不能补写当前结果',
    [start(), notify(exit(7).update, 'child_test'), exit(0)],
    success,
  ),
  sample(
    '取消时的负退出码不覆盖已有真实失败',
    [start(), exit(7), start('call_b'), exit(-1, 'call_b')],
    {
      rows: [
        ['call_test', 'failed'],
        ['call_b', 'unknown'],
      ],
    },
    { stop: 'cancelled' },
  ),
  sample('强关缺少可靠结果', [start()], { rows: [['call_test', 'unknown']] }, { stop: 'closed' }),
  sample('终端错号不能证明失败', [start(), exit(7, 'call_test', 'other')], {
    rows: [['call_test', 'unknown']],
  }),
  sample(
    '跨页期间目录变化',
    [...read, { at: 'end', pages: [page('turn_1'), { ...page('turn_0'), revision: 'changed' }] }],
    success,
    { history },
  ),
  sample(
    '跨页稳定，旧边界在下一页',
    [...read, { at: 'end', pages: [page('turn_1'), page('turn_0')] }],
    { ...success, details: [[1, 'turn_1', '计划前']] },
    { history },
  ),
  sample('旧边界消失', [...read, { at: 'end', pages: [page('turn_1')] }], success, { history }),
  sample('已有会话未取到旧边界', [...read, end], success, { history, before: null }),
  sample('外部写入，无法证明独占', [...read, { ...end, exclusive: false }], success, { history }),
  sample('已确认非分页历史不支持逐条读取', [...read, end], success, { history, mode: 'legacy' }),
  ...unsafeEntries.map(([name, entries]) =>
    sample(
      name,
      [...read, end],
      {
        ...success,
        reads: [[1, 'turn_1']],
      },
      { history: { turn_1: entries } },
    ),
  ),
]
