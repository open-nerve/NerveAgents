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

it.each(['same', 'another'])('首版重放仅编号相同而消息摘要不符，拒绝来自 %s 的结论', (text) => {
  const result = missingMessages(
    [{ ...turn, text }, ...message('fragment', 'unrelated'), ...message('tail', 'older-tail')],
    {
      promptHash: hashPrompt('same'),
      legacy: true,
      nativeIds: [mark('fragment', 'original')],
    },
  )
  expect(result.messages).toEqual([])
})

it('首版重放须有唯一回合和消息摘要相符才允许补录后文', () => {
  const result = missingMessages(
    [turn, ...message('fragment', 'original'), ...message('tail', 'correct')],
    {
      promptHash: hashPrompt('same'),
      legacy: true,
      nativeIds: [mark('fragment', 'original')],
    },
  )
  expect(result.messages).toEqual([
    { messageId: 'fragment', text: 'original' },
    { messageId: 'tail', text: 'correct' },
  ])
})

it('首版相同编号与消息出现在另一提问下时不能补那一回合的后文', () => {
  const result = missingMessages(
    [
      { ...turn, text: 'other' },
      ...message('fragment', 'original'),
      ...message('tail', 'unrelated'),
    ],
    {
      promptHash: hashPrompt('same'),
      legacy: true,
      nativeIds: [mark('fragment', 'original')],
    },
  )
  expect(result.messages).toEqual([])
})

it.each([
  ['A', 'XAB'],
  ['AB', 'BAC'],
  ['AB', 'AXB'],
  ['AB', 'ACB'],
])('首版的已存消息 %s 必须按原顺序位于重放内容 %s 的开头', (known, replay) => {
  const result = missingMessages([turn, ...Array.from(replay!, (id) => message(id, id)).flat()], {
    promptHash: hashPrompt('same'),
    legacy: true,
    nativeIds: Array.from(known!, (id) => mark(id, id)),
  })
  expect(result.messages).toEqual([])
})

it('首版允许重放合并或拆开同一原生消息，但不接收插入的段', () => {
  const marks = {
    promptHash: hashPrompt('same'),
    legacy: true as const,
    nativeIds: [mark('a', 'A'), mark('a#2', 'B'), mark('b', 'C')],
  }
  const end = [...message('b', 'C'), ...message('tail', 'D')]
  for (const segments of [
    [...message('a', 'AB')],
    [...message('a', 'A'), ...message('a#2', 'B')],
  ]) {
    expect(missingMessages([turn, ...segments, ...end], marks).messages.map((m) => m.text)).toEqual(
      ['C', 'D'],
    )
  }
  expect(missingMessages([turn, ...message('a', 'ABX'), ...end], marks).messages).toEqual([])
})
