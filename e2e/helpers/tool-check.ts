// 随机剧本在每一段正文后发起一次工具调用。同名的并行调用、审批和强停后的尾段另算。
// 这里从剧本推导事件表，不用驱动、服务端或网页的合并逻辑。
import { isDeepStrictEqual } from 'node:util'
import { expect, vi } from 'vitest'
import type { DurableRecord, SegmentSummary, ToolRow, ToolStatus } from '@nerveagents/protocol'
import type { Stack } from './stack.js'
import { patient } from './api.js'

export interface ToolTurn {
  id: string
  turnId: string
  n: number
  prefix: string[]
  total: number
  ending: string
  approvalId?: string
  parallel?: 'command' | 'integration'
}

interface Expected {
  item: string
  state: ToolStatus
  approval?: string
}

function expected(t: ToolTurn, i: number, ended: boolean) {
  const calls: Expected[] = [{ item: `t-${t.n}-${i}`, state: 'succeeded' }]
  if (t.parallel && i === 0)
    calls.push({ item: `parallel-${t.n}`, state: ended ? 'failed' : 'running' })
  if (t.approvalId && i === t.prefix.length - 1)
    calls.push({ item: `ask-${t.n}`, state: ended ? 'unknown' : 'running', approval: t.approvalId })
  return calls
}

function position(r: ToolRow) {
  return { recordId: r.recordId, segmentId: r.segmentId, callKey: r.body.callKey }
}
type Positions = ReturnType<typeof position>[]

// 抽签的轮次都很短。这里要求完整的一页，窗口被裁短、整段消失也算失败。
async function read(s: Stack, t: ToolTurn, ended: boolean) {
  const page = await s.api.history(t.id)
  expect(page.page.hasBefore || page.page.hasAfter).toBe(false)
  const records = page.records.filter((r) => r.turnId === t.turnId)
  const messages = records.filter((r) => r.kind === 'agent_message')
  const segments = records.filter((r) => r.kind === 'segment')
  const count = ended ? t.total : t.prefix.length
  expect(messages.length, 'message count').toBe(count)
  expect(segments.length, 'segment count').toBe(count)
  const end = records.find((r) => r.kind === 'turn_end')
  expect(!!end).toBe(ended)
  const sent = receipts(s, t.id).filter((r) => r.turnId === t.turnId)
  const keys = sent.filter((r) => r.kind === 'tool_call')
  const order: Positions = []
  for (const [i, segment] of segments.entries()) {
    expect(messages[i]!.messageId).toBe(`m-${t.n}-${i}`)
    const closedBy = (messages[i + 1] ?? end)?.recordId
    let last = messages[i]!.recordId
    const members = await s.api.members(t.id, segment.recordId, page.epoch)
    expect(members.page.hasBefore || members.page.hasAfter).toBe(false)
    expect(members.segment).toEqual(segment)
    const calls = expected(t, i, ended)
    const summary: SegmentSummary = {
      lastRecordId: segment.recordId,
      calls: calls.length,
      approvals: 0,
      queued: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      unknown: 0,
      pending: 0,
      approved: 0,
      refused: 0,
      answered: 0,
      expired: 0,
      ...(closedBy && { closedBy }),
    }
    for (const [j, { item, state, approval }] of calls.entries()) {
      const row = members.records[j]
      if (row?.kind !== 'tool_call') throw new Error('tool is missing or out of order')
      if (j === 0) expect(row.recordId).toBe(segment.recordId)
      expect(row.turnId).toBe(t.turnId)
      expect(row.segmentId).toBe(segment.recordId)
      expect(BigInt(row.recordId)).toBeGreaterThan(BigInt(last))
      last = row.recordId
      const first = keys[order.length]
      expect(first?.body.ref?.itemId, 'native tool identity').toBe(item)
      expect(row.body.callKey, 'original call').toBe(first?.body.callKey)
      expect(row.body.summary.status, 'tool state').toBe(state)
      summary[state === 'pending' ? 'queued' : state]++
      const here = position(row)
      order.push(here)
      if (!approval) {
        expect(row.body.approvals).toEqual([])
        continue
      }
      const card = members.records[j + 1]
      if (card?.kind !== 'approval') throw new Error('the associated approval is missing')
      expect(card.turnId).toBe(t.turnId)
      expect(card.segmentId).toBe(row.segmentId)
      expect(card.body.approvalId).toBe(approval)
      expect(card.call).toEqual(here)
      expect(row.body.approvals).toEqual([
        { recordId: card.recordId, segmentId: segment.recordId, approvalId: approval },
      ])
      expect(BigInt(card.recordId)).toBeGreaterThan(BigInt(last))
      last = card.recordId
      summary.approvals++
      const result = !ended
        ? 'pending'
        : t.ending === 'yes'
          ? 'approved'
          : t.ending === 'no'
            ? 'refused'
            : 'expired'
      summary[result]++
      expect(card.body.state).toEqual(
        result === 'approved' || result === 'refused'
          ? { status: 'answered', optionId: t.ending }
          : { status: result },
      )
    }
    expect(members.records.length).toBe(summary.calls + summary.approvals)
    if (closedBy) expect(BigInt(last)).toBeLessThan(BigInt(closedBy))
    expect(segment.body).toEqual({ ...summary, lastRecordId: last })
  }
  expect(keys).toHaveLength(order.length)
  expect(new Set(order.map((r) => r.callKey)).size).toBe(order.length)
  return order
}

export async function snapshot(s: Stack, turns: ToolTurn[]) {
  const before = new Map<string, Positions>()
  for (const t of turns) {
    const visible = await vi.waitFor(() => read(s, t, false), patient)
    before.set(t.turnId, visible)
  }
  return before
}

export async function checkTools(s: Stack, turns: ToolTurn[], before: Map<string, Positions>) {
  for (const t of turns) {
    if (t.ending === 'delete') continue
    const actual = await read(s, t, true)
    const first = before.get(t.turnId)
    if (first) expect(actual.slice(0, first.length), 'tool moved after reconnect').toEqual(first)
  }
  await checkReceipts(s, turns)
}

// 同一序号重传时可以重新组批，记录内容与原序号不能动。失败只报固定分类。
function receipts(s: Stack, id: string) {
  const events: DurableRecord[] = []
  for (const batch of s.link.passed('edge', 'records')) {
    if (batch.sessionId !== id) continue
    if (batch.confirmedSeq !== undefined) expect(batch.confirmedSeq + 1).toBe(batch.records[0]!.seq)
    for (const r of batch.records) {
      const old = events[r.seq - 1]
      if (old) expect(isDeepStrictEqual(old, r), 'a retransmission changed an event').toBe(true)
      else {
        expect(r.seq, 'non-contiguous upload').toBe(events.length + 1)
        events.push(r)
      }
    }
  }
  return events
}

async function checkReceipts(s: Stack, turns: ToolTurn[]) {
  const waiting = new Map<string, number[]>()
  for (const { line, sessionId, type, through } of s.link.transfers) {
    const key = line + '-' + sessionId
    const sent = waiting.get(key) ?? []
    if (type === 'records') sent.push(through)
    else expect(through, 'acknowledgement for the wrong batch or connection').toBe(sent.shift())
    waiting.set(key, sent)
  }
  const actual = await s.sql<[string, number, string, string, string | null, boolean]>(`
  SELECT json_build_array(session_id,seq,turn_id,kind,event_id,rejection IS NOT NULL OR gap_before)
  FROM record_receipt ORDER BY session_id,seq`)
  const sessions = [...new Set(turns.filter((t) => t.ending !== 'delete').map((t) => t.id))].sort()
  const expected = sessions.flatMap((id) => {
    const sent = receipts(s, id)
    const acks = s.link.passed('center', 'records_ack').filter((a) => a.sessionId === id)
    expect(acks.at(-1)?.ackedSeq).toBe(sent.length)
    for (const ack of acks) {
      expect(ack.rejected).toBeUndefined()
      expect(ack.ackedSeq).toBeLessThanOrEqual(sent.length)
    }
    return sent.map((r) => [id, r.seq, r.turnId, r.kind, r.eventId ?? null, false])
  })
  expect(actual, 'different receipts or deleted data left behind').toEqual(expected)
  expect(s.link.passed('center', 'tool_detail_read')).toHaveLength(0)
}
