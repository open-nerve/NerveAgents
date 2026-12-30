import { expect } from 'vitest'

/** 只比较恢复后必须原样保留的字段。首版没有 eventId，合成的新记录另给编号。 */
export interface RecoveryEvent {
  sessionId: string
  turnId: string
  seq: number
  eventId?: string
  nativeId?: string
  kind: string
  body: object
}

export interface RecoveryObservation {
  pending: RecoveryEvent[]
  processed: RecoveryEvent[]
  executions: number
}

/** unknown 只对恢复程序未知。试验一侧在中断前独立数过送达次数。 */
type Delivery = 'sent' | 'unsent' | { unknown: 0 | 1 }
type Location = 'edge' | 'center' | 'both'

/**
 * 逐项给出应在哪一侧，确认丢失的项两边都要逐字段对上。
 * 允许不同会话交错，保留每个会话内的实际顺序和重复项。
 */
export function expectRecovery(
  events: readonly RecoveryEvent[],
  locations: readonly Location[],
  delivery: Delivery,
  { pending, processed, executions }: RecoveryObservation,
): void {
  expect(executions).toBeLessThanOrEqual(1)
  if (delivery === 'sent') expect(executions).toBe(1)
  else expect(executions).toBe(delivery === 'unsent' ? 0 : delivery.unknown)

  expect(locations).toHaveLength(events.length)
  const bySession = (a: RecoveryEvent, b: RecoveryEvent) => a.sessionId.localeCompare(b.sessionId)
  const atEdge = events.filter((_, i) => locations[i] !== 'center')
  const atCenter = events.filter((_, i) => locations[i] !== 'edge')
  expect(pending.toSorted(bySession), 'edge').toStrictEqual(atEdge.sort(bySession))
  expect(processed.toSorted(bySession), 'center').toStrictEqual(atCenter.sort(bySession))
  // 中心已收、Edge 尚未清除的结尾必须是同一条。
  const ended = new Map<string, RecoveryEvent>()
  for (const event of [...processed, ...pending]) {
    if (event.kind !== 'turn_end') continue
    const key = JSON.stringify([event.sessionId, event.turnId])
    if (ended.has(key)) expect(event, key).toStrictEqual(ended.get(key))
    ended.set(key, event)
  }
}

const turn = { sessionId: 's1', turnId: 't1' }

/** 实际输入由假 agent、派活指令、队列和审批标记分别产生。 */
export const interruptedTurn: RecoveryEvent[] = [
  { ...turn, seq: 41, kind: 'agent_message', nativeId: 'm1', body: { text: 'first' } },
  {
    ...turn,
    seq: 42,
    kind: 'approval_requested',
    body: {
      approvalId: 'a1',
      toolKind: 'execute',
      title: 'check',
      detail: {},
      options: [{ optionId: 'yes', kind: 'allow_once', label: 'Allow' }],
    },
  },
  {
    ...turn,
    seq: 43,
    kind: 'approval_resolved',
    body: { approvalId: 'a1', outcome: 'answered', optionId: 'yes' },
  },
  { ...turn, seq: 44, kind: 'agent_message', nativeId: 'm2', body: { text: 'second' } },
  { ...turn, seq: 45, kind: 'turn_end', body: { reason: 'interrupted' } },
]

/** T08、T10 的合成故障。第二条是中心无法交付的审批，第三条有自己的累计确认。 */
export const rejectedApproval: RecoveryEvent[] = [
  {
    ...turn,
    seq: 1,
    eventId: 'e1',
    kind: 'agent_message',
    nativeId: 'm1',
    body: { text: 'ready' },
  },
  {
    ...turn,
    seq: 2,
    eventId: 'e2',
    kind: 'approval_requested',
    body: { approvalId: 'a1', toolKind: 'execute', title: 'request', detail: {}, options: [] },
  },
  {
    ...turn,
    seq: 3,
    eventId: 'e3',
    kind: 'notice',
    body: { code: 'adapter_exited', message: 'stopped' },
  },
  { ...turn, seq: 4, eventId: 'e4', kind: 'turn_end', body: { reason: 'interrupted' } },
]

/** 各断点的两端记录之外，还要单独核对已落盘确认、拒收处置和实际取消。 */
export const receiptChecks = {
  stalled: { locations: ['center', 'edge', 'edge'], ack: 1, handled: [], cancelled: [] },
  blocked: { locations: ['center', 'both', 'both'], ack: 1, handled: [], cancelled: [] },
  saved: { locations: ['center', 'both', 'both'], ack: 1, handled: [2], cancelled: [] },
  settled: {
    locations: ['center', 'center', 'center', 'center'],
    ack: 4,
    handled: [2],
    cancelled: ['a1'],
  },
} as const

/** T12 在当前绑定切换到 thread_new 后重放两次。旧调用的开始也会再到。 */
export const lateReceipts = [
  { type: 'binding', sessionId: 's1', turnId: 't1', nativeSessionId: 'thread_test' },
  {
    type: 'result',
    sessionId: 's1',
    turnId: 't1',
    threadId: 'thread_test',
    nativeTurnId: 'turn_1',
    itemId: 'call_test',
    status: 'failed',
  },
  {
    type: 'start',
    sessionId: 's1',
    turnId: 't1',
    threadId: 'thread_test',
    nativeTurnId: 'turn_1',
    itemId: 'call_test',
  },
  { type: 'expire', sessionId: 's1', turnId: 't1', approvalId: 'approval_plan' },
  {
    type: 'result',
    sessionId: 's1',
    turnId: 'missing',
    threadId: 'thread_test',
    nativeTurnId: 'turn_1',
    itemId: 'call_test',
    status: 'failed',
  },
] as const

/** 计划前后各一行。旧回合的迟到回执、审批补失效及缺回合更新都已送达。 */
export const afterLateReceipts = {
  binding: 'thread_new',
  running: [{ sessionId: 's1', turnId: 't2', nativeSessionId: 'thread_new' }],
  ended: ['t1'],
  calls: [
    {
      ...turn,
      threadId: 'thread_test',
      nativeTurnId: 'turn_1',
      itemId: 'call_test',
      callKey: 'k1',
      status: 'failed',
    },
    {
      ...turn,
      threadId: 'thread_test',
      nativeTurnId: 'turn_2',
      itemId: 'call_test',
      callKey: 'k2',
      status: 'succeeded',
    },
  ],
  approvals: [
    { ...turn, approvalId: 'approval_plan', outcome: 'answered', optionId: 'implement_plan' },
  ],
  gaps: ['missing'],
}
