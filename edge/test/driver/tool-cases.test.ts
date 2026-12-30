import { expect, it } from 'vitest'
import { Replay } from '../../src/driver/acp/reopen.js'
import { Translator } from '../../src/driver/acp/translate.js'
import {
  collision,
  expectToolCase,
  parallel,
  planReuse,
  terminalFirst,
  vanished,
  type ToolObservation,
} from './tool-cases.js'

// 首版能表示的情况直接走驱动。这里只转换观察结果，不在测试里做归并或原生定位。
it.each([parallel, terminalFirst])('重放 · $name', (sample) => {
  const translator = new Translator()
  const replay = new Replay()
  for (const step of sample.input.steps) {
    if (!('update' in step)) throw new Error('此处只接受 ACP 通知')
    for (const event of translator.update(step.update)) replay.add(event)
  }
  for (const event of translator.boundary()) replay.add(event)

  const actual: ToolObservation = {
    rows: [],
    messages: [],
    approvals: [],
    reads: [],
    visibleDetails: [],
  }
  let text = ''
  for (const event of replay.finish()) {
    if (event.type === 'activity') {
      const { toolCallId, status } = event
      // 首版只有工具号。两个样本中编号本来就各不相同，不据此判断重号。
      if (status !== 'completed' && status !== 'failed') throw new Error('未收到终态')
      actual.rows.push({
        callKey: toolCallId,
        toolCallId,
        status: status === 'completed' ? 'succeeded' : 'failed',
      })
    } else if (event.type === 'message_delta') {
      text += event.text
    } else if (event.type === 'message_done') {
      actual.messages.push({ afterRows: actual.rows.length, text })
      text = ''
    }
  }
  expect(text).toBe('')
  expectToolCase(sample, actual)
})

it.each([planReuse, collision, vanished])('实时通知和同号误配 · $name', (sample) => {
  const translator = new Translator()
  const approvals: ToolObservation['approvals'] = []
  const rows: ToolObservation['rows'] = []
  const starts: string[] = []
  for (const step of sample.input.steps) {
    if ('request' in step) {
      const { events, shown } = translator.approval(step.request)
      expect(events).toEqual([])
      expect(shown?.toolKind).toBe('switch_mode')
      expect(shown?.options.map((option) => option.optionId)).toEqual([
        'implement_plan',
        'revise_plan',
      ])
    }
    if ('answer' in step) approvals.push({ approvalId: step.approvalId, decision: step.answer })
    if (!('update' in step)) continue
    for (const event of translator.update(step.update)) {
      if (event.type !== 'activity' || event.toolCallId !== 'call_test') continue
      if (event.status === 'in_progress') starts.push(event.toolCallId)
      if (event.status !== 'completed' && event.status !== 'failed') continue
      // 这三个样本每次执行各有一次终态。首版无 callKey，用终态的观察位置标记被注入的行。
      rows.push({
        callKey: `observed_${rows.length}`,
        toolCallId: event.toolCallId,
        status: event.status === 'completed' ? 'succeeded' : 'failed',
      })
    }
  }
  expect(starts).toEqual(sample.expected.rows.map(([id]) => id))
  // 把仅剩的或最新的同号正文错交给每一行。即使行数、状态都对，也得报出归属错误。
  const replies = Object.values(sample.input.history).flat()
  expect(replies).toHaveLength(sample === planReuse ? 2 : 1)
  const last = replies.at(-1)!
  expect(last.id).toBe('call_test')
  const visibleDetails = rows.map(({ callKey }) => ({ callKey, ...last }))
  expect(() =>
    expectToolCase(sample, { rows, approvals, messages: [], reads: [], visibleDetails }),
  ).toThrow(sample === planReuse ? '回看归属' : '可见详情')
})
