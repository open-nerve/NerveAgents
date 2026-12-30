// 串行写入的原件与进度在本机可能重叠，按最后一个序号取值。只看概览，
// 不解析排队中的正文。进度轮换后仍须核对上一回合尚未确认的修正。
import { isDeepStrictEqual } from 'node:util'
import type { DurableRecord, ToolCallBody, ToolDetailRead, ToolRef } from '@nerveagents/protocol'
import type { Progress } from './tool-journal.js'
import type { NewRecord } from './spool.js'

export type ToolRecord = Extract<
  DurableRecord,
  { kind: 'tool_scope' | 'tool_call' | 'tool_update' | 'tool_tracking' }
>
type Evidence = {
  blocked: boolean
  tracking: boolean
  scope: boolean
  ended: boolean
  latest?: ToolCallBody
}

function sameItem(a: ToolRef, b: ToolRef) {
  if (
    a.driver !== b.driver ||
    !a.itemId ||
    a.itemId !== b.itemId ||
    !a.threadId ||
    a.threadId !== b.threadId
  )
    return false
  return a.nativeTurnId && b.nativeTurnId
    ? a.nativeTurnId === b.nativeTurnId
    : a.scopeId === b.scopeId
}

export const running = (status: string) => status === 'running' || status === 'pending'

/** 同时供刚收到的修正和正在等盘的修正使用。 */
export function invalidates(q: ToolDetailRead, record: NewRecord) {
  if (record.kind === 'turn_end') return record.turnId === q.turnId && q.phase === 'runtime'
  if (record.kind !== 'tool_call' && record.kind !== 'tool_update') return false
  const { callKey, ref, summary } = record.body
  if (callKey !== q.callKey) return !!ref && sameItem(ref, q.ref)
  return (
    record.turnId !== q.turnId ||
    !isDeepStrictEqual(q.ref, ref) ||
    running(summary.status) !== (q.phase === 'runtime')
  )
}

export function toolEvidence(
  q: ToolDetailRead,
  progress: Iterable<Progress>,
  queue: readonly { tool?: ToolRecord; end?: string }[],
  rejected: ReadonlySet<number>,
): Evidence {
  const out: Evidence = { blocked: false, tracking: false, scope: false, ended: false }
  let seq = 0
  function observe(record: Progress | ToolRecord) {
    const sameTurn = record.turnId === q.turnId
    switch (record.kind) {
      case 'turn_end':
        if (sameTurn) out.ended = true
        break
      case 'tool_tracking':
        if (sameTurn && record.body.mode === 'enabled') out.tracking = true
        break
      case 'tool_scope':
        if (record.body.scopeId === q.ref.scopeId) {
          if (
            !sameTurn ||
            rejected.has(record.seq) ||
            record.body.threadId !== q.ref.threadId ||
            (q.ref.nativeTurnId && !record.body.turnIds.includes(q.ref.nativeTurnId))
          )
            out.blocked = true
          else out.scope = true
        }
        break
      case 'tool_call':
      case 'tool_update': {
        const { ref, callKey } = record.body
        if (callKey !== q.callKey) {
          if (ref && sameItem(ref, q.ref)) out.blocked = true
          break
        }
        if (
          !sameTurn ||
          !ref ||
          rejected.has(record.seq) ||
          ref.state === 'conflict' ||
          ref.state === 'unavailable' ||
          ref.bindingVersion > q.bindingVersion ||
          ref.scopeId !== q.ref.scopeId ||
          ref.threadId !== q.ref.threadId ||
          ref.itemId !== q.ref.itemId ||
          (ref.itemType && ref.itemType !== q.ref.itemType) ||
          (ref.nativeTurnId && ref.nativeTurnId !== q.ref.nativeTurnId)
        )
          out.blocked = true
        if (record.seq > seq) {
          out.latest = record.body
          seq = record.seq
        }
      }
    }
  }
  for (const entry of progress) observe(entry)
  for (const { tool, end } of queue) {
    if (tool) observe(tool)
    if (end === q.turnId) out.ended = true
  }
  if (out.latest) {
    if (!isDeepStrictEqual(q.ref, out.latest.ref)) out.blocked = true
    out.latest = structuredClone(out.latest)
  }
  return out
}
