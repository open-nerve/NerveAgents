// 新回合的重放只接受已记录的连续前缀。消息和工具共用顺序，审批既不重发，也不移动。
import { randomUUID } from 'node:crypto'
import type { ToolCallBody, ToolRef, ToolSummary } from '@nerveagents/protocol'
import type { DriverEvent, ToolActivity } from './driver/types.js'
import { parseSegmentId, segmentId } from './driver/segments.js'
import { Assembler, type Message } from './session/assembler.js'
import { fit, MAX_TEXT_BYTES } from './session/limits.js'
import { hashPrompt, type RunningTurn } from './store/running-turns.js'
import type { Progress } from './store/tool-journal.js'

type Recorded = Extract<Progress, { kind: 'agent_message' | 'tool_call' }>
type Entry = ToolActivity | Message
type Piece =
  | { kind: 'agent_message'; nativeId: string; body: Omit<Message, 'messageId'> }
  | { kind: 'tool_call' | 'tool_update'; body: ToolCallBody }
type Match = { results: Map<string, ToolActivity>; tail: Piece[] }
type State = {
  order: Recorded[]
  calls: Map<string, ToolCallBody>
  phases: Map<string, string>
  mayHaveSwitched: boolean
}
const final = (status: ToolSummary['status']) =>
  status === 'failed' || status === 'succeeded' || status === 'cancelled'

function* candidates(events: DriverEvent[], turn: RunningTurn): Generator<Entry[]> {
  let current: Entry[] | undefined
  let texts = new Assembler(Infinity)
  for (const event of events) {
    if (event.type === 'turn_started') {
      if (current) yield current
      texts = new Assembler(Infinity)
      current = hashPrompt(event.text) === turn.promptHash ? [] : undefined
      continue
    }
    if (!current) continue
    if (event.type === 'message_delta') texts.add(event.messageId, event.text)
    if (event.type === 'message_done') {
      const part = texts.finish(event.messageId)
      if (part) current.push(part)
    }
    if (event.type === 'activity') {
      if (
        !event.first ||
        event.late ||
        event.ref.threadId !== turn.nativeSessionId ||
        !event.ref.itemId
      ) {
        current = undefined
        continue
      }
      current.push(event)
    }
    if (
      (event.type === 'message_delta' ||
        event.type === 'message_done' ||
        event.type === 'activity') &&
      !event.replayed
    )
      current = undefined
  }
  if (current) yield current
}

/** 逐条核实已落盘的消息片段和调用，只从唯一匹配的回合追加尾部。 */
function match(
  entries: Entry[],
  { order, calls, phases, mayHaveSwitched }: State,
): Match | undefined {
  const results = new Map<string, ToolActivity>()
  const suffix = new Map<string, number>()
  const ids = new Map<string, Set<string>>()
  let cursor = 0
  let part: Message | undefined
  let offset = 0
  let last: Map<string, Message> | undefined
  let evidence = false
  for (const recorded of order) {
    if (recorded.kind === 'tool_call') {
      // ACP 可把工具前后的同号正文合成一条。只保留已验过开头的这条正文的读取位置，
      // 调用仍逐条按序核实。若后面还有同号段，无法确定边界，不跨调用移动或拼接。
      if (part) {
        if (!last) {
          last = new Map()
          for (const entry of entries)
            if ('messageId' in entry) last.set(parseSegmentId(entry.messageId).base, entry)
        }
        if (last.get(parseSegmentId(part.messageId).base) !== part) return
      }
      const row = entries[cursor++]
      const key = recorded.body.callKey
      const old = calls.get(key)?.ref
      if (!row || !('callKey' in row) || !old?.itemId || old.state === 'conflict') return
      const { ref } = row
      const native = phases.get(key)
      if (
        old.threadId !== ref.threadId ||
        old.itemId !== ref.itemId ||
        (old.itemType && ref.itemType && old.itemType !== ref.itemType) ||
        (ref.nativeTurnId && native !== ref.nativeTurnId)
      )
        return
      // 重号各自要有已落盘的范围，且重放自身也必须提供原生回合依据。
      const phase = native && native === ref.nativeTurnId && ref.state === 'confirmed' ? native : ''
      // 计划切换后两次同号执行可能只重放一次，甚至把它们合成一条冲突通知。
      // 文字能证明产品回合，却不能证明这条通知属于计划还是实施。
      if (mayHaveSwitched && !phase) return
      const known = ids.get(old.itemId)
      if (known && (!phase || known.has('') || known.has(phase))) return
      const seen = known ?? new Set<string>()
      seen.add(phase)
      ids.set(old.itemId, seen)
      evidence ||= !!phase
      results.set(key, row)
      continue
    }
    const { base, n } = parseSegmentId(recorded.nativeId)
    suffix.set(base, Math.max(n, suffix.get(base) ?? 0))
    let remaining = recorded.length
    const chunks: string[] = []
    while (remaining > 0) {
      if (!part) {
        const next = entries[cursor++]
        if (!next || !('messageId' in next)) return
        part = next
      }
      if (parseSegmentId(part.messageId).base !== base) return
      const length = Math.min(remaining, part.text.length - offset)
      chunks.push(part.text.slice(offset, offset + length))
      remaining -= length
      offset += length
      if (offset === part.text.length) {
        offset = 0
        part = undefined
      }
    }
    const text = chunks.join('')
    if (!text || hashPrompt(text) !== recorded.hash) return
    // 恰好写满和超限截断有相同的长度。只有缺标志的旧进度才按下一个完整字符保守判断。
    if (
      part &&
      (recorded.truncated ??
        fit(text + part.text.slice(offset, offset + 2), MAX_TEXT_BYTES).length === text.length)
    ) {
      offset = 0
      part = undefined
    }
    evidence = true
  }
  if (!evidence) return
  const tail: Piece[] = []
  while (part || cursor < entries.length) {
    const entry = part ?? entries[cursor++]!
    part = undefined
    if ('callKey' in entry) {
      const { ref, summary } = entry
      if (!ref.itemId || ref.state === 'conflict' || ids.has(ref.itemId)) return
      ids.set(ref.itemId, new Set(['']))
      // 不授予重放里新发现的行任何未经独立核实的详情权限。
      tail.push({
        kind: 'tool_call',
        body: {
          callKey: randomUUID(),
          summary: { ...summary, status: final(summary.status) ? summary.status : 'unknown' },
          ref: { ...ref, state: 'unavailable' },
        },
      })
      continue
    }
    const { base, n } = parseSegmentId(entry.messageId)
    const next = Math.max(n, (suffix.get(base) ?? 0) + 1)
    const nativeId = segmentId(base, next)
    const texts = new Assembler()
    texts.add(nativeId, entry.text.slice(offset))
    offset = 0
    const missing = texts.finish(nativeId)
    if (!missing?.text.trim()) continue
    suffix.set(base, next)
    const { text, truncated } = missing
    tail.push({ kind: 'agent_message', nativeId, body: { text, ...(truncated && { truncated }) } })
  }
  return { results, tail }
}

function verified(events: DriverEvent[], state: State, turn: RunningTurn) {
  let found: Match | undefined
  for (const entries of candidates(events, turn)) {
    const candidate = match(entries, state)
    if (!candidate) continue
    if (found) return
    found = candidate
  }
  return found
}

/** 独占执行已经结束。未能确定绑定的行保留概览，不能继续显示正在执行。 */
export function trackedReplay(events: DriverEvent[], progress: Progress[], turn: RunningTurn) {
  const order: Recorded[] = []
  const calls = new Map<string, ToolCallBody>()
  for (const entry of progress) {
    if (entry.kind === 'agent_message' || entry.kind === 'tool_call') order.push(entry)
    if (entry.kind === 'tool_call' || entry.kind === 'tool_update')
      calls.set(entry.body.callKey, entry.body)
  }
  const plans = new Set<string>()
  const scopes = new Map<string, string>()
  const scopeSeq = new Map<string, number>()
  const byItem = new Map<string, number>()
  const firstSeq = new Map<string, number>()
  for (const entry of progress) {
    if (entry.kind === 'approval_requested' && entry.plan) plans.add(entry.approvalId)
    if (entry.kind === 'approval_resolved' && entry.outcome === 'answered' && !entry.implemented)
      plans.delete(entry.approvalId)
    if (entry.kind === 'tool_call') {
      firstSeq.set(entry.body.callKey, entry.seq)
      const item = entry.body.ref?.itemId
      if (item) byItem.set(item, (byItem.get(item) ?? 0) + 1)
    }
    if (entry.kind !== 'tool_scope') continue
    const { scopeId, threadId, turnIds } = entry.body
    scopeSeq.set(scopeId, entry.seq)
    const native =
      turnIds.length === 1 && threadId === turn.nativeSessionId ? turnIds[0] : undefined
    if (!native || native === turn.tracking?.before || scopes.has(scopeId)) scopes.set(scopeId, '')
    else scopes.set(scopeId, native)
  }
  const phases = new Map<string, string>()
  for (const [key, { ref }] of calls) {
    if (!ref?.itemType || !ref.itemId || ref.threadId !== turn.nativeSessionId) continue
    const native = scopes.get(ref.scopeId)
    if (
      native &&
      (ref.state === 'pending' || (ref.state === 'confirmed' && ref.nativeTurnId === native))
    )
      phases.set(key, native)
  }
  const mayHaveSwitched = plans.size > 0
  const found = verified(events, { order, calls, phases, mayHaveSwitched }, turn)
  const suspicious = new Set<string>()
  // 有原生回合编号的明确冲突可以独立撤销。未指明阶段的重号只能阻止新增授权。
  const revoked = new Map<string, Set<string>>()
  for (const event of events) {
    if (event.type !== 'activity' || !event.replayed || event.late) continue
    const { itemId, threadId, nativeTurnId, state } = event.ref
    if (!itemId || state !== 'conflict' || threadId !== turn.nativeSessionId) continue
    suspicious.add(itemId)
    if (!nativeTurnId) continue
    const ids = revoked.get(nativeTurnId) ?? new Set<string>()
    ids.add(itemId)
    revoked.set(nativeTurnId, ids)
  }
  const records: Piece[] = []
  let conflicted = false
  for (const [callKey, row] of calls) {
    const { summary, ref } = row
    const observed = found?.results.get(callKey)
    const result = observed?.summary.status
    const native = phases.get(callKey)
    // 目录核对和逐行更新分开落盘。只恢复当时已在该范围内的唯一原件。
    // 此后加入的调用、尚待区分的阶段或有冲突的编号不能借用这次确认。
    const checked =
      ref?.itemId &&
      !mayHaveSwitched &&
      byItem.get(ref.itemId) === 1 &&
      !suspicious.has(ref.itemId) &&
      (firstSeq.get(callKey) ?? Infinity) < (scopeSeq.get(ref.scopeId) ?? 0)
    const confirmed =
      native &&
      (checked || (observed?.ref.state === 'confirmed' && observed.ref.nativeTurnId === native))
    // 重放发现复用或冲突，在原位置撤销引用。两份结果不按先后裁决。
    const conflict =
      !!(native && ref?.itemId && revoked.get(native)?.has(ref.itemId)) ||
      observed?.ref.state === 'conflict' ||
      (!!result && final(result) && final(summary.status) && result !== summary.status)
    conflicted ||= conflict
    const status = final(summary.status)
      ? summary.status
      : !conflict && result && final(result)
        ? result
        : 'unknown'
    const state: ToolRef['state'] | undefined = conflict
      ? 'conflict'
      : ref?.state === 'pending'
        ? confirmed
          ? 'confirmed'
          : 'unavailable'
        : ref?.state
    if (state === ref?.state && status === summary.status) continue
    records.push({
      kind: 'tool_update',
      body: {
        callKey,
        summary: { ...summary, status },
        ...(ref &&
          state && {
            ref:
              state === ref.state
                ? ref
                : {
                    ...ref,
                    state,
                    ...(state === 'confirmed' && native && { nativeTurnId: native }),
                    bindingVersion: ref.bindingVersion + 1,
                  },
          }),
      },
    })
  }
  return found && !conflicted
    ? { records: [...records, ...found.tail], incomplete: false }
    : { records, incomplete: true }
}
