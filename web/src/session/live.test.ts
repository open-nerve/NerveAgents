import type { ActivityEvent, MessageDeltaEvent, TimelineRecord } from '@nerveagents/protocol'
import { describe, expect, it } from 'vitest'
import { LiveTurn } from './live.js'

const base = { turnId: 't', id: 80, at: '2026-11-01T01:10:20.000Z' }
const message: TimelineRecord = {
  ...base,
  kind: 'agent_message',
  messageId: 'a',
  body: { text: 'ok' },
}
const delta = (offset: number, text: string, messageId = 'a'): MessageDeltaEvent => ({
  kind: 'message_delta',
  messageId,
  offset,
  text,
})
const tool = (
  status: ActivityEvent['status'],
  title = 'work',
  toolCallId = 'tool',
): ActivityEvent => ({ kind: 'activity', title, status, toolCallId, toolKind: 'test' })
const usage = { kind: 'usage', used: 80, size: 500 } as const

describe('live turn', () => {
  it('uses UTF-16 offsets, overwrites overlaps and ignores late duplicates without truncating', () => {
    const turn = new LiveTurn('t')
    turn.push(delta(0, '先🌿'))
    const first = turn.messages
    turn.push(delta(3, 'abc'))
    turn.push(delta(3, 'abc'))
    turn.push(delta(0, '先🌿'))
    turn.push(delta(4, 'de'))
    expect(turn.messages).toEqual([{ turnId: 't', messageId: 'a', text: '先🌿ade' }])
    expect(first[0]?.text).toBe('先🌿')
  })
  it('does not display text after a gap, but accepts a full replay and a complete record', () => {
    const turn = new LiveTurn('t')
    turn.push(delta(0, 'A'))
    turn.push(delta(2, 'C'))
    turn.push(delta(7, 'missing', 'b'))
    expect(turn.messages.map((m) => m.text)).toEqual(['A'])
    turn.push(delta(0, 'ABC'))
    expect(turn.messages[0]?.text).toBe('ABC')
    turn.record(message)
    expect(turn.messages).toEqual([])
  })
  it('keeps independent messages, handles a complete record first and rejects late pieces', () => {
    const turn = new LiveTurn('t')
    turn.record(message)
    turn.push(delta(0, 'A'))
    turn.push(delta(0, 'B', 'b'))
    turn.record({ ...message, messageId: 'b', turnId: 'previous' })
    expect(turn.messages.map((m) => m.messageId)).toEqual(['b'])
  })
  it.each(['completed', 'failed'] as const)(
    'takes the latest tool title, removes %s and ignores its late progress',
    (status) => {
      const turn = new LiveTurn('t')
      turn.push(tool('pending'))
      turn.push(tool('in_progress', 'changed'))
      expect(turn.activities).toEqual([tool('in_progress', 'changed')])
      turn.push(tool('in_progress', 'copy', 'copy'))
      turn.push(tool(status))
      turn.push(tool('in_progress'))
      expect(turn.activities).toEqual([tool('in_progress', 'copy', 'copy')])
    },
  )
  it.each(['completed', 'interrupted', 'failed', 'cancelled'] as const)(
    'closes all unfinished content on %s, including late events',
    (reason) => {
      const turn = new LiveTurn('t')
      turn.push(tool('in_progress'))
      turn.push(delta(0, 'unfinished'))
      turn.push(usage)
      expect(turn.usage).toEqual(usage)
      turn.record({ ...base, kind: 'turn_end', body: { reason } })
      turn.push(tool('in_progress'))
      turn.push(delta(0, 'late'))
      turn.push(usage)
      expect(turn.messages).toEqual([])
      expect(turn.activities).toEqual([])
      expect(turn.usage).toBeUndefined()
    },
  )
})
