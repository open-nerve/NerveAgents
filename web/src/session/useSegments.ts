import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ApprovalLocation,
  ApprovalRow,
  HistoryRecord,
  SegmentRow,
  ToolLocation,
  ToolRow,
} from '@nerveagents/protocol'
import type { HistoryView } from './history.js'
import { compare } from './history-pages.js'

export type SegmentView = Pick<
  HistoryView,
  | 'loading'
  | 'members'
  | 'cards'
  | 'pending'
  | 'confirmed'
  | 'epoch'
  | 'generation'
  | 'subscribed'
  | 'loadMembers'
  | 'locate'
  | 'loadOlder'
  | 'gapBefore'
>
type Intent = { expanded: boolean; turnId: string; epoch: string | undefined; first?: string }
type Destination = ApprovalLocation | ToolLocation
export type DisplayRow = HistoryRecord | ToolRow
function memberKey(row: ToolRow | ApprovalRow) {
  return row.kind === 'approval' ? 'approval:' + row.body.approvalId : 'tool:' + row.body.callKey
}

function firstKey(view: SegmentView, row: SegmentRow) {
  const first = view.members.get(row.recordId)?.records[0]
  return first?.recordId === row.recordId ? memberKey(first) : undefined
}

function expand(view: SegmentView, row: SegmentRow, intents: Map<string, Intent>) {
  const saved = intents.get(row.recordId)
  if (
    saved?.turnId === row.turnId &&
    (saved.epoch === view.epoch || (saved.first && saved.first === firstKey(view, row)))
  )
    return saved.expanded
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
  function choose(id: string, expanded: boolean) {
    const { records, view } = current.current
    const row = records.find((r) => r.kind === 'segment' && r.recordId === id)
    if (!view || row?.kind !== 'segment') return
    const first = firstKey(view, row)
    set((prev) =>
      new Map(prev).set(id, {
        expanded,
        turnId: row.turnId,
        epoch: view.epoch,
        ...(first ? { first } : {}),
      }),
    )
  }
  // 首次点开时成员可能尚未返回。只在原代号内补记身份，换代后据此核对。
  if (view) {
    let updated: Map<string, Intent> | undefined
    for (const row of records) {
      if (row.kind !== 'segment') continue
      const intent = intents.get(row.recordId)
      if (!intent || intent.first || intent.turnId !== row.turnId || intent.epoch !== view.epoch)
        continue
      const first = firstKey(view, row)
      if (first) {
        updated ??= new Map(intents)
        updated.set(row.recordId, { ...intent, first })
      }
    }
    if (updated) set(updated)
  }
  useEffect(() => {
    if (!view?.subscribed || !view.confirmed) return
    for (const row of records) {
      if (row.kind !== 'segment' || view.members.has(row.recordId)) continue
      const intent = intents.get(row.recordId)
      const verify =
        intent?.expanded &&
        intent.first &&
        intent.turnId === row.turnId &&
        intent.epoch !== view.epoch
      if (open.has(row.recordId) || verify) void view.loadMembers(row.recordId)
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
    choose(target.segmentId, true)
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
