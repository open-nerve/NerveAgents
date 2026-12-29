import { expect, it } from 'vitest'
import { Translator } from '../src/driver/acp/translate.js'
import { parseSegmentId, segmentId } from '../src/driver/segments.js'
import type { DriverEvent } from '../src/driver/types.js'
import { missingMessages } from '../src/missing-messages.js'
import { hashPrompt } from '../src/store/running-turns.js'

const turn: DriverEvent = { type: 'turn_started', text: 'same', replayed: true }
const message = (messageId: string, text: string): DriverEvent[] => [
  { type: 'message_delta', messageId, text },
  { type: 'message_done', messageId },
]
const mark = (nativeId: string, text: string) => ({
  nativeId,
  length: text.length,
  hash: hashPrompt(text),
})

it('keeps the original id distinct from a suffix even when the original contains escapes', () => {
  const ids = ['m', 'm#2', 'm%232', 'm%25232', '#', 'm#3#2', 'a\nb']
  const seen = new Set<string>()
  for (const base of ids) {
    for (const n of [1, 2, 3, 12]) {
      const id = segmentId(base, n)
      expect(parseSegmentId(id)).toEqual({ base, n })
      expect(seen.has(id)).toBe(false)
      seen.add(id)
    }
  }
  const translator = new Translator()
  const deltas = ['m', 'm#2', 'm', 'm%232'].flatMap((messageId) =>
    translator
      .update({
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: { type: 'text', text: 'x' },
      })
      .flatMap((e) => (e.type === 'message_delta' ? [e.messageId] : [])),
  )
  expect(deltas).toEqual(['m', 'm%232', 'm#2', 'm%25232'])
})

it('does not take a later terminal turn with the same prompt and a suffix-like id', () => {
  const events = [
    turn,
    ...message(segmentId('m', 1), 'one more'),
    ...message(segmentId('m#2', 1), 'still here'),
    turn,
    ...message(segmentId('m#2', 1), 'from another turn'),
  ]
  const result = missingMessages(events, {
    promptHash: hashPrompt('same'),
    nativeIds: [mark('m', 'one')],
  })
  expect(result).toEqual({
    differing: 0,
    messages: [
      { messageId: 'm', text: 'one' },
      { messageId: 'm#2', text: ' more' },
      { messageId: 'm%232', text: 'still here' },
    ],
  })
})

it('matches a long turn and returns only the last marked message and new text', () => {
  const ids = Array.from({ length: 5000 }, (_, i) => `m-${i}`)
  const result = missingMessages(
    [turn, ...ids.flatMap((id) => message(id, id)), ...message('new', 'tail')],
    {
      promptHash: hashPrompt('same'),
      nativeIds: ids.map((id) => mark(id, id)),
    },
  )
  expect(result).toEqual({
    differing: 0,
    messages: [
      { messageId: 'm-4999', text: 'm-4999' },
      { messageId: 'new', text: 'tail' },
    ],
  })
}, 30_000)
