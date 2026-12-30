import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ApprovalLocation,
  ApprovalRow,
  HistoryRecord,
  SegmentRow,
  ToolLocation,
  ToolRow,
} from '@nerveagents/protocol'
import type { HistoryView } from './history.js'
import { compare, newer } from './history-pages.js'

export type SegmentView = Pick<
  HistoryView,
  | 'loading'
  | 'members'
  | 'cards'
  | 'pending'
  | 'pendingPreview'
  | 'confirmed'
  | 'epoch'
  | 'generation'
  | 'subscribed'
  | 'loadMembers'
  | 'locate'
  | 'loadOlder'
  | 'gapBefore'
>
type Intent = {
  expanded: boolean
  turnId: string
  epoch: string | undefined
  proof?: { id: string; key: string }
}
type Destination = ApprovalLocation | ToolLocation
export type DisplayRow = HistoryRecord | ToolRow
function memberKey(row: ToolRow | ApprovalRow) {
  return row.kind === 'approval' ? 'approval:' + row.body.approvalId : 'tool:' + row.body.callKey
}

function witness(view: SegmentView, row: SegmentRow, id = row.recordId) {
  const member = view.members.get(row.recordId)?.records.find((r) => r.recordId === id)
  if (member?.turnId === row.turnId) return { id, key: memberKey(member) }
}

function verified(view: SegmentView, row: SegmentRow, saved: Intent) {
  return (
    saved.epoch === view.epoch ||
    (saved.proof && saved.proof.key === witness(view, row, saved.proof.id)?.key)
  )
}

function expand(view: SegmentView, row: SegmentRow, intents: Map<string, Intent>) {
  const saved = intents.get(row.recordId)
  if (saved?.turnId === row.turnId && verified(view, row, saved)) return saved.expanded
  return !row.body.closedBy
}

// 主列表、待办和段成员有各自的读取位置。只有明确属于同一张卡时才共用一行。
function merge(
  records: HistoryRecord[],
  view: SegmentView | undefined,
  intents: Map<string, Intent>,
) {
  const rows: DisplayRow[] = []
  const open = new Set<string>()
  const cards = new Map<string, ApprovalRow>()
  const after = new Map<string, string>()
  function add(row: DisplayRow) {
    if (row.kind === 'approval')
      cards.set(row.body.approvalId, view?.cards.get(row.body.approvalId) ?? row)
    else rows.push(row)
  }
  for (const row of records) {
    add(row)
    if (row.kind !== 'segment' || !view || !expand(view, row, intents)) continue
    open.add(row.recordId)
    const page = view.members.get(row.recordId)
    if (!page) continue
    for (const entry of page.records) add(entry)
    const last = page.records.at(-1)
    if (last && page.hasAfter) after.set(last.recordId, row.recordId)
  }
  for (const card of view?.pending ?? []) add(card)
  for (const [id, row] of view?.pendingPreview ?? []) {
    const known = view?.cards.get(id) ?? cards.get(id)
    if (known && known.body.state.status !== 'pending') continue
    // 未核实的空闲预览不能遮掉已经确认的占用。
    cards.set(
      id,
      known && (known.answerCommandId || !newer(row.revision, known.revision)) ? known : row,
    )
  }
  for (const card of cards.values()) rows.push(card)
  rows.sort((a, b) => compare(a, b) || (a.kind === 'segment' ? -1 : b.kind === 'segment' ? 1 : 0))
  return { rows, open, after }
}

type Focus = { target: Destination; from?: ApprovalLocation; generation: number }
export function useSegments(records: HistoryRecord[], view?: SegmentView) {
  const [intents, set] = useState(new Map<string, Intent>())
  const [focus, aim] = useState<Focus>()
  const current = useRef({ records, view })
  useLayoutEffect(() => {
    current.current = { records, view }
  }, [records, view])
  const [lost, failed] = useState(false)
  const list = useRef<HTMLOListElement>(null)
  const request = useRef(0)
  const { rows, open, after } = useMemo(
    () => merge(records, view, intents),
    [records, view, intents],
  )
  function choose(id: string, expanded: boolean, target?: string) {
    const { records, view } = current.current
    const row = records.find((r) => r.kind === 'segment' && r.recordId === id)
    if (!view || row?.kind !== 'segment') return
    set((prev) => {
      const old = prev.get(id)
      // 从待办直接跳入时窗口未必含首行。优先沿用已验证的首行，否则记住定位过的成员。
      const proof =
        witness(view, row) ??
        (old?.turnId === row.turnId && old.epoch === view.epoch ? old.proof : undefined) ??
        witness(view, row, target)
      return new Map(prev).set(id, {
        expanded,
        turnId: row.turnId,
        epoch: view.epoch,
        ...(proof && { proof }),
      })
    })
  }
  // 首次展开等成员到达再记身份。换代核对后，即使窗口再次移动也保留选择。
  if (view) {
    let updated: Map<string, Intent> | undefined
    for (const row of records) {
      if (row.kind !== 'segment') continue
      const intent = intents.get(row.recordId)
      if (!intent || intent.turnId !== row.turnId) continue
      const first = witness(view, row)
      const same = intent.epoch === view.epoch
      if (same ? first && intent.proof?.id !== first.id : verified(view, row, intent)) {
        updated ??= new Map(intents)
        updated.set(row.recordId, { ...intent, ...(first && { proof: first }), epoch: view.epoch })
      }
    }
    if (updated) set(updated)
  }
  const verifiedAt = useRef(new WeakSet<Intent>())
  useLayoutEffect(() => {
    if (!view?.subscribed || !view.confirmed) return
    for (const row of records) {
      if (row.kind !== 'segment' || view.members.has(row.recordId)) continue
      const intent = intents.get(row.recordId)
      const verify =
        intent?.expanded &&
        intent.proof &&
        intent.turnId === row.turnId &&
        intent.epoch !== view.epoch
      if (
        verify &&
        intent.proof &&
        intent.proof.id !== row.recordId &&
        !verifiedAt.current.has(intent)
      ) {
        verifiedAt.current.add(intent)
        void view.locate(intent.proof.id, row.recordId)
      } else if (open.has(row.recordId) || verify) void view.loadMembers(row.recordId)
    }
  }, [open, view, records, intents])
  async function jump(target: Destination, from?: ApprovalLocation) {
    if (!view) return
    const ticket = ++request.current
    failed(false)
    await view.locate(target.recordId, target.segmentId)
    const latest = current.current.view
    if (
      ticket !== request.current ||
      !latest ||
      latest.generation !== view.generation ||
      !list.current
    )
      return
    const entry = latest.members
      .get(target.segmentId)
      ?.records.find((r) => r.recordId === target.recordId)
    const matches =
      entry?.kind === 'tool_call'
        ? 'callKey' in target && target.callKey === entry.body.callKey
        : entry?.kind === 'approval' &&
          'approvalId' in target &&
          target.approvalId === entry.body.approvalId
    if (!matches || entry?.segmentId !== target.segmentId) {
      failed(true)
      return
    }
    choose(target.segmentId, true, target.recordId)
    aim({ target, generation: view.generation, ...(from ? { from } : {}) })
  }
  const generation = view?.generation
  useLayoutEffect(() => {
    if (!focus || focus.generation !== generation) return
    const node = list.current?.querySelector<HTMLElement>(
      `[data-record-id="${focus.target.recordId}"]`,
    )
    node?.focus({ preventScroll: true })
    node?.scrollIntoView?.({ block: 'center' })
  }, [focus, generation])
  return {
    list,
    rows,
    open,
    after,
    lost,
    jump,
    toggle: (id: string) => choose(id, !open.has(id)),
    back: focus?.from && focus.generation === generation ? focus : undefined,
  }
}
