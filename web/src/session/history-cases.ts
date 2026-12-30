// V04。只把输入副本交给被测实现。首版直接消费原审批卡，新版另读事务和网络时序。
// 编号沿用首版数字供旧页面使用。模拟新版接口时按十进制字符串传输。
import type { ApprovalTimelineRecord } from '@nerveagents/protocol'
import { expect } from 'vitest'

function approval(id: number, approvalId: string): ApprovalTimelineRecord {
  return {
    kind: 'approval',
    id,
    at: '2026-12-10T12:00:00.000Z',
    turnId: 't',
    body: {
      approvalId,
      title: '检查 ' + approvalId,
      toolKind: 'run',
      detail: {},
      options: [
        { kind: 'allow_once', label: '批准一次', optionId: 'yes' },
        { kind: 'reject_once', label: '拒绝一次', optionId: 'no' },
      ],
      state: { status: 'pending' },
    },
  }
}

const refused = approval(12, 'earlier')
refused.body.state = { status: 'answered', optionId: 'no' }

export const historyInput = {
  // 初始快照按正式文字划段。第 200 行是独立通知，三个审批占原记录位置。
  revision: '8',
  user: 1,
  messages: [3, 5, 7],
  notice: 200,
  cards: [refused, approval(13, 'first'), approval(109, 'target')],
  tools: [
    { id: 2, status: 'running' },
    { id: 4, status: 'running' },
    { id: 6, status: 'succeeded' },
    { id: 10, status: 'running' },
    ...Array.from({ length: 288 }, (_, i) => i + 11)
      .filter((id) => ![12, 13, 109, 200].includes(id))
      .map((id) => ({ id, status: 'succeeded' })),
    { id: 299, status: 'cancelled' },
    { id: 300, status: 'unknown' },
  ],
  // 预算按合成单位计。普通成员占一份，变大的卡另占正文长度。
  budget: 200,
  firstMain: 4,
  anchor: { id: '150', offset: -7, focus: '151' },
  draft: '待发送',
  changes: [
    { revision: '9', failed: [2, 4], coverage: 'complete' },
    { revision: '10', readable: 6 },
    { revision: '11', succeeded: 10, enlarge: 'target', extra: 'x'.repeat(100) },
    { revision: '12', message: 301 },
  ],
  // 变化、待审批每页各一项。先保留初次读取的响应，结束时逆序交付。
  recovery: {
    // 主列表之前的历史和第 4 段的首次展开均挂起，补齐后再交付旧响应。
    delayFirstSegment: '4',
    silent: ['9', '10'],
    memberFirst: '11',
    failMemberPage: 2,
    failChangePage: 2,
    afterFirstObject: '12',
    hints: ['12', '11', '12', '10', '12'],
  },
  // 断线期间另一页占用，重连只读握手。未送达先释放。再次同时答复，
  // 指令完成后再给卡终态，最后才回两份 HTTP 结果和开头挂起的旧页。
  undelivered: { tab: '甲', approvalId: 'target', optionId: 'no' },
  delivery: ['乙', '甲'],
  answers: [
    { tab: '甲', approvalId: 'target', optionId: 'yes' },
    { tab: '乙', approvalId: 'target', optionId: 'no' },
  ],
  end: { id: 302, reason: 'cancelled' },
  next: { user: 303, messages: [304, 305], end: 306, reason: 'completed' },
}

export const identityInput = {
  draft: '未发送',
  before: { epoch: 'old', revision: '8', id: '10', call: 'A', card: 'old-card' },
  after: { epoch: 'new', revision: '8', id: '10', call: 'B', card: 'new-card' },
  interruptions: ['换库', '撤销登录', '换线', '删除会话', '修订倒退'],
  missingView: ['订阅', '历史'],
}

export type Reading = { id: string; offset: number; focus: string }

export function expectReading(reading: Reading) {
  expect(reading, '上翻位置和焦点').toEqual({ id: '150', offset: -7, focus: '151' })
}

export function expectLateFinish(row: { id: string; status: string }) {
  expect(row, '第 300 行后才结束的旧调用').toEqual({ id: '10', status: 'succeeded' })
}

export function expectRecovered(rows: [string, string, boolean][]) {
  expect(rows, '另一段失败和仅能力变化').toEqual([
    ['4', 'failed', false],
    ['6', 'succeeded', true],
  ])
}

export function expectWindow(ids: string[]) {
  // 第 200 行不是成员，原来第 200 个成员是 210。
  expect(ids, '原窗口无缺口').toEqual([
    ...Array.from({ length: 190 }, (_, i) => String(10 + i)),
    ...Array.from({ length: 10 }, (_, i) => String(201 + i)),
  ])
}

export function expectRecovery(actual: {
  confirmed: string[]
  retry: boolean
  upper: string[]
  early: string[]
  partial: { gap: boolean; enabled: boolean; ids: string[] }
  window: string[]
  retained: boolean
  archive: { id: string; revision: string; failed: number }
  initialStats: SegmentStats
}) {
  // 成员成功、变化页失败、原上界全部补完、追赶插入的结论。
  expect(actual.confirmed, '主列表的四次确认位置').toEqual(['8', '8', '11', '12'])
  expect(actual.retry, '缺页可重试').toBe(true)
  expect(new Set(actual.upper), '页间有写入仍固定上界').toEqual(new Set(['11']))
  expect(actual.early, '未加载段不追加到末尾').toEqual([])
  expect(actual.partial.gap, '成员缺口可重试').toBe(true)
  expect(actual.partial.enabled, '局部失败不阻断已核实的待办').toBe(true)
  expectWindow(actual.partial.ids)
  expectWindow(actual.window)
  expectOlder(actual.archive)
  expect(actual.initialStats, '只读前 200 项时的整段统计').toEqual({
    id: '10',
    calls: 287,
    running: 1,
    failed: 0,
    cancelled: 1,
    unknown: 1,
    approvals: 3,
    pending: 2,
    approved: 0,
    refused: 1,
    expired: 0,
  })
  expect(actual.retained, '补页后保留手动展开').toBe(true)
}

type SegmentStats = {
  id: string
  calls: number
  failed: number
  running: number
  cancelled: number
  unknown: number
  approvals: number
  pending: number
  approved: number
  refused: number
  expired: number
}

export type HistoryView = {
  // 展开所有段后按显示位置取行。成员含编号和实际状态，通知、结论、结果独立占位。
  rows: string[]
  segments: SegmentStats[]
  coverage: string
  readable: string[]
  pending: string[]
  final: string[]
  rejected: string[]
}

export function expectHistory(visible: HistoryView, reloaded: HistoryView) {
  expect(visible, '重连与重新加载的完整视图').toEqual(reloaded)
  // 即使两条路径都丢失同一行或算错同一份统计也要报错。
  const succeeded = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => start + i + ':succeeded')
  expect(visible.rows, '各行位置、状态和通知').toEqual([
    '1:user',
    '2:failed',
    '3:message',
    '4:failed',
    '5:message',
    '6:succeeded',
    '7:message',
    '10:succeeded',
    '11:succeeded',
    '12:no',
    '13:expired',
    ...succeeded(14, 95),
    '109:yes',
    ...succeeded(110, 90),
    '200:notice',
    ...succeeded(201, 98),
    '299:cancelled',
    '300:unknown',
    '301:message',
    '302:cancelled',
    '303:user',
    '304:message',
    '305:message',
    '306:completed',
  ])
  const single = {
    calls: 1,
    running: 0,
    cancelled: 0,
    unknown: 0,
    approvals: 0,
    pending: 0,
    approved: 0,
    refused: 0,
    expired: 0,
  }
  expect(visible.segments, '整段统计').toEqual([
    { ...single, id: '2', failed: 1 },
    { ...single, id: '4', failed: 1 },
    { ...single, id: '6', failed: 0 },
    {
      id: '10',
      calls: 287,
      failed: 0,
      running: 0,
      cancelled: 1,
      unknown: 1,
      approvals: 3,
      pending: 0,
      approved: 1,
      refused: 1,
      expired: 1,
    },
  ])
  expect(visible.coverage, '同一事务的回合覆盖').toBe('complete')
  expect(visible.readable, '能力变化').toEqual(['6'])
  expect(visible.pending, '未决卡清空').toEqual([])
  expectLabels(visible)
}

export function expectLabels(view: Pick<HistoryView, 'final' | 'rejected'>) {
  expect(view.final, '完整回合的最终正文编号').toEqual(['305'])
  expect(view.rejected, '拒绝后已批准，取消不显示拒绝').toEqual([])
}

export function expectApproval(actual: {
  outside: string[]
  located: string
  returned: string
  occupied: string[]
  incomplete: string[]
  pendingBeforeResult: string
  busy: boolean[]
  retryEnabled: boolean
  earlyDoneBlocked: boolean
  queued: string[]
  replies: [string, boolean][]
  effective: string[]
  pending: string[]
  original: string
}) {
  expect(actual.outside, '折叠区外的两张卡').toEqual(['first', 'target'])
  expect(actual.located, '定位第二张原卡').toBe('109')
  expect(actual.returned, '焦点返回指定入口').toBe('target')
  // 断线、重连后占用、释放、并发提交、指令完成但卡尚未终结。
  expect(actual.occupied, '占用、释放、再次占用、终态都推进版本').toEqual(['14', '15', '16', '17'])
  expect(actual.incomplete, '待办页未读完时保留旧集合').toEqual(['first', 'target'])
  expect(actual.pendingBeforeResult, '指令完成不代替卡终态').toBe('pending')
  expect(actual.retryEnabled, '断线时已释放的审批重新可答').toBe(true)
  expect(actual.earlyDoneBlocked, '指令完成先于占用推送仍不可答').toBe(true)
  expect(actual.busy, '占用与释放').toEqual([true, true, false, true, true])
  expect(actual.queued, '并发提交只入队一次').toEqual(['甲:target:yes'])
  expect(actual.replies, '两份答复只有甲获准').toEqual([
    ['乙', false],
    ['甲', true],
  ])
  expect(actual.effective, '只有一份答复生效').toEqual(['target:yes'])
  expect(actual.pending, '旧待办页不得复活已答卡').toEqual(['first'])
  expect(actual.original, '迟到的原段页不得回退原卡').toBe('yes')
}

export function expectIdentity(
  actual: {
    draft: string
    stale: string[]
    enabledBeforeCheck: boolean
    requests: number
    call: string | null
    card: string | null
  },
  replaced: boolean,
) {
  expect(actual.draft, '保留草稿').toBe('未发送')
  expect(actual.stale, '旧游标、旧卡、旧答复与旧详情失效').toEqual([])
  expect(actual.enabledBeforeCheck, '核对前不可操作').toBe(false)
  expect(actual.requests, '仅点击时读取一次详情').toBe(1)
  expect(actual.call, '同号同修订的调用隔离').toBe(replaced ? 'B' : null)
  expect(actual.card, '重新核对前后待处理卡隔离').toBe(replaced ? 'new-card' : null)
}

export function expectMismatch(actual: {
  draft: string
  enabled: boolean
  mismatch: boolean
  retries: number
}) {
  expect(actual, '缺少视图回显时停用操作并提示版本不匹配').toEqual({
    draft: '未发送',
    enabled: false,
    mismatch: true,
    retries: 0,
  })
}

// 换线或修订倒退后，即使原调用、原卡和数据代号全都未变，上一条连接的请求仍然失效。
export function expectReopened(
  actual: {
    active: boolean
    epoch: string
    call: string
    card: string
    source: string
    revision: string
    detail: string | null
    answer: string | null
  },
  rolledBack: boolean,
) {
  expect(actual, '核对后拒收前一连接的答复、详情和分页').toEqual({
    active: true,
    epoch: 'old',
    call: 'A',
    card: 'old-card',
    source: 'fresh',
    revision: rolledBack ? '7' : '8',
    detail: null,
    answer: null,
  })
}

// 读修订 8 时挂起向前翻页，主列表已经补齐 9 后再交付。立即核对，后续展开不能掩盖回退。
export function expectOlder(segment: { id: string; revision: string; failed: number }) {
  expect(segment, '迟到的上翻页不覆盖已知的段更新').toEqual({ id: '2', revision: '9', failed: 1 })
}
