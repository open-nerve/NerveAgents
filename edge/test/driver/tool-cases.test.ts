import { expect, it } from 'vitest'
import { Replay } from '../../src/driver/acp/reopen.js'
import { Translator } from '../../src/driver/acp/translate.js'
import type { DriverEvent } from '../../src/driver/types.js'
import {
  collision,
  duplicate,
  expectToolCase,
  parallel,
  planReuse,
  terminalFirst,
  vanished,
  type ToolObservation,
} from './tool-cases.js'

function collect(events: DriverEvent[]) {
  const actual: ToolObservation = {
    rows: [],
    messages: [],
    approvals: [],
    reads: [],
    visibleDetails: [],
  }
  let text = ''
  for (const event of events) {
    if (event.type === 'activity') {
      const { callKey, summary, ref } = event
      actual.rows.push({ callKey, toolCallId: ref.itemId!, status: summary.status })
    } else if (event.type === 'message_delta') {
      text += event.text
    } else if (event.type === 'message_done') {
      actual.messages.push({ afterRows: actual.rows.length, text })
      text = ''
    }
  }
  expect(text).toBe('')
  return actual
}

it.each([duplicate, parallel, terminalFirst])('重放 · $name', (sample) => {
  const translator = new Translator()
  const replay = new Replay()
  for (const step of structuredClone(sample.input.steps)) {
    if (!('update' in step)) throw new Error('此处只接受 ACP 通知')
    for (const event of translator.update(step.update)) replay.add(event)
  }
  for (const event of translator.boundary()) replay.add(event)
  expectToolCase(sample, collect(replay.finish()))
})

it.each([planReuse, collision, vanished])('实时通知和同号误配 · $name', (sample) => {
  const translator = new Translator()
  const input = structuredClone(sample.input)
  const approvals: ToolObservation['approvals'] = []
  const live = new Replay()
  // T07 核实目录。此处给出已核实的阶段，不能从一条用户消息或相同命令推算。
  const scope = { executionId: 'execution', threadId: input.threadId, scopeId: 'plan' }
  translator.begin(scope)
  for (const step of input.steps) {
    if ('request' in step) {
      const { events, shown, plan, callKey } = translator.approval(step.request)
      expect(events).toEqual([])
      expect(plan).toBe(true)
      expect(callKey).toBeUndefined()
      expect(shown?.toolKind).toBe('switch_mode')
      expect(shown?.options.map((option) => option.optionId)).toEqual([
        'implement_plan',
        'revise_plan',
      ])
    }
    if ('answer' in step) approvals.push({ approvalId: step.approvalId, decision: step.answer })
    if (!('update' in step)) continue
    for (const event of translator.update(step.update)) live.add(event)
    if ('toolCallId' in step.update && step.update.toolCallId === 'plan-review:test') {
      for (const event of translator.boundary()) live.add(event)
      translator.begin({ ...scope, scopeId: 'implementation' })
    }
  }
  for (const event of translator.boundary()) live.add(event)
  const original = live.finish().filter((e) => e.type === 'activity')
  const { rows } = collect(original)
  expect(rows.map((r) => [r.toolCallId, r.status])).toEqual(sample.expected.rows)
  if (sample === collision) {
    expect(original.map((r) => r.ref.state)).toEqual(['conflict', 'conflict'])
  }
  const keysBeforeReplay = rows.map((r) => r.callKey)
  expect(new Set(keysBeforeReplay).size).toBe(rows.length)
  if (sample === planReuse) {
    expect(rows).toHaveLength(2)
    const replay = new Replay()
    const reopened = new Translator()
    reopened.begin({ ...scope, replayed: true }, original)
    const history = input.steps.find((s) => 'replay' in s)!.replay
    for (const note of history) {
      const u = note.update
      if (u.sessionUpdate === 'user_message_chunk') replay.userChunk(u)
      for (const e of reopened.update(u)) replay.add(e)
      if ('toolCallId' in u && u.toolCallId === 'plan-review:test') {
        for (const e of reopened.boundary()) replay.add(e)
        reopened.begin({ ...scope, scopeId: 'implementation', replayed: true }, original)
      }
    }
    for (const e of reopened.boundary()) replay.add(e)
    const again = collect(replay.finish())
    expect(again.rows).toStrictEqual(rows)
  }
  // 把仅剩的或最新的同号正文错交给每一行。即使行数、状态都对，也得报出归属错误。
  const replies = Object.values(input.history).flat()
  expect(replies).toHaveLength(sample === planReuse ? 2 : 1)
  const last = replies.at(-1)!
  expect(last.id).toBe('call_test')
  const visibleDetails = rows.map(({ callKey }) => ({ callKey, ...last }))
  expect(() =>
    expectToolCase(sample, {
      rows,
      approvals,
      messages: [],
      reads: [],
      visibleDetails,
      keysBeforeReplay,
    }),
  ).toThrow(sample === planReuse ? '回看归属' : '可见详情')
})

it('在分割文字前识别重复首报，保留失败的工具结果', () => {
  const t = new Translator()
  const replay = new Replay()
  for (const step of structuredClone(duplicate.input.steps)) {
    if ('update' in step) for (const event of t.update(step.update)) replay.add(event)
  }
  for (const e of t.boundary()) replay.add(e)
  expect.soft(replay.finish().filter((e) => e.type === 'message_done')).toHaveLength(1)
  expect(replay.finish().filter((e) => e.type === 'activity')).toMatchObject([
    { summary: { status: 'failed' } },
  ])
})
