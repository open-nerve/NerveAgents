import { describe, expect, it } from 'vitest'
import { agentText, approvalOptions, Translator } from '../../src/driver/acp/translate.js'

const chunk = (text: string, messageId?: string) => ({
  sessionUpdate: 'agent_message_chunk',
  ...(messageId !== undefined && { messageId }),
  content: { type: 'text', text },
})
const delta = (messageId: unknown, text: string) => ({ type: 'message_delta', messageId, text })
const done = (messageId: unknown) => ({ type: 'message_done', messageId })
const tool = { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run', kind: 'execute' }
const completed = { response: { stopReason: 'end_turn' } }

describe('message boundaries', () => {
  it('ends a message when the next one, a tool call or the turn comes', () => {
    const t = new Translator()
    expect(t.update(chunk('a', 'm1'))).toEqual([delta('m1', 'a')])
    expect(t.update(chunk('b', 'm2'))).toEqual([done('m1'), delta('m2', 'b')])
    expect(t.update(tool)).toEqual([done('m2'), expect.objectContaining({ type: 'activity' })])
    t.update(chunk('c', 'm3'))
    expect(t.turnEnd(completed)).toEqual([done('m3'), { type: 'turn_end', reason: 'completed' }])
  })

  it('does not end a message for an update of a known tool call, the title or usage', () => {
    const t = new Translator()
    t.update(tool)
    t.update(chunk('a', 'm1'))
    for (const update of [
      { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
      { sessionUpdate: 'session_info_update', title: 'T' },
      { sessionUpdate: 'usage_update', used: 1, size: 2 },
    ]) {
      expect(t.update(update)).not.toContainEqual(done('m1'))
    }
    expect(t.update(chunk('b', 'm1'))).toEqual([delta('m1', 'b')])
  })

  it('adds a suffix when an ended message gets more text', () => {
    const t = new Translator()
    const ids = []
    for (const toolCallId of ['t1', 't2', 't3']) {
      ids.push(...t.update(chunk('x', 'm1')))
      t.update({ ...tool, toolCallId })
    }
    expect(ids).toEqual([delta('m1', 'x'), delta('m1#2', 'x'), delta('m1#3', 'x')])
  })

  it('makes its own id for chunks without one', () => {
    const t = new Translator()
    const [first] = t.update(chunk('a'))
    const [second] = t.update(chunk('b'))
    const id = expect.stringMatching(/^edge-/)
    expect(first).toEqual(delta(id, 'a'))
    expect(second).toEqual({ ...first, text: 'b' })
    t.update(tool)
    const [third] = t.update(chunk('c'))
    expect(third).toEqual(delta(id, 'c'))
    expect(third).not.toMatchObject({ messageId: (first as { messageId: string }).messageId })
  })
})

describe('tool calls', () => {
  it('accumulates fields and only overwrites those an update has', () => {
    const t = new Translator()
    t.update(tool)
    expect(
      t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed' }),
    ).toEqual([
      { type: 'activity', toolCallId: 't1', toolKind: 'execute', title: 'Run', status: 'failed' },
    ])
    expect(
      t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', title: null, status: 'odd' }),
    ).toMatchObject([{ title: 'Run', status: 'failed' }])
  })

  it('starts an activity for an update without a preceding call', () => {
    const t = new Translator()
    expect(t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't9' })).toEqual([
      { type: 'activity', toolCallId: 't9', toolKind: 'other', title: '', status: 'pending' },
    ])
  })

  it('builds the approval detail from the accumulated call and the request', () => {
    const t = new Translator()
    const diff = { type: 'diff', path: '/w/a', oldText: 'old', newText: 'new' }
    t.update({ ...tool, kind: 'edit', content: [{ type: 'mystery' }, diff, null] })
    t.update(chunk('a', 'm1'))
    expect(t.approval({ toolCallId: 't1', title: 'Edit a' })).toEqual({
      events: [done('m1')],
      toolKind: 'edit',
      title: 'Edit a',
      detail: { diffs: [{ path: '/w/a', oldText: 'old', newText: 'new' }] },
    })
    expect(t.approval({ toolCallId: 't2', rawInput: { command: 'ls', cwd: '/w' } }).detail).toEqual(
      { command: 'ls', cwd: '/w' },
    )
    const note = { type: 'content', content: { type: 'text', text: 'why' } }
    expect(t.approval({ toolCallId: 't1', content: [note] }).detail.diffs).toHaveLength(1)
    expect(t.approval({ toolCallId: 't3', title: 'Network' })).toEqual({
      events: [],
      toolKind: 'other',
      title: 'Network',
      detail: {},
    })
  })

  it('leaves out options it does not understand', () => {
    expect(
      approvalOptions([
        { optionId: 'a', name: 'Yes', kind: 'allow_once' },
        { optionId: 'b', name: 'Later', kind: 'ask_later' },
        { optionId: '', name: 'Empty', kind: 'reject_once' },
        null,
      ]),
    ).toEqual([{ optionId: 'a', kind: 'allow_once', label: 'Yes' }])
    expect(approvalOptions(undefined)).toEqual([])
  })
})

describe('other updates', () => {
  it('passes on the title and usage', () => {
    const t = new Translator()
    expect(t.update({ sessionUpdate: 'session_info_update', title: 'T' })).toEqual([
      { type: 'title_changed', title: 'T' },
    ])
    expect(t.update({ sessionUpdate: 'usage_update', used: 1, size: 2 })).toEqual([
      { type: 'usage', used: 1, size: 2 },
    ])
  })

  it('ignores what it does not know', () => {
    const t = new Translator()
    for (const update of [
      undefined,
      null,
      'text',
      {},
      { sessionUpdate: 'something_new' },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'hologram' } },
      { sessionUpdate: 'agent_message_chunk' },
      chunk('', 'm1'),
      { sessionUpdate: 'tool_call' },
      { sessionUpdate: 'session_info_update', title: null },
      { sessionUpdate: 'usage_update', used: 'many' },
    ]) {
      expect(t.update(update)).toEqual([])
    }
  })
})

describe('end of turn', () => {
  const end = (result: Parameters<Translator['turnEnd']>[0]) => new Translator().turnEnd(result)

  it('maps the stop reasons', () => {
    expect(end(completed)).toEqual([{ type: 'turn_end', reason: 'completed' }])
    expect(end({ response: { stopReason: 'cancelled' } })).toEqual([
      { type: 'turn_end', reason: 'cancelled' },
    ])
    for (const stopReason of ['max_tokens', 'max_turn_requests', 'refusal', 'new_reason']) {
      expect(end({ response: { stopReason } })).toEqual([
        { type: 'turn_end', reason: 'failed', message: stopReason },
      ])
    }
    expect(end({ error: 'boom' })).toEqual([
      { type: 'turn_end', reason: 'failed', message: 'boom' },
    ])
  })

  it('takes usage only when it is complete', () => {
    const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
    const response = { stopReason: 'end_turn', usage: { ...usage, cachedReadTokens: 4 } }
    expect(end({ response })).toEqual([{ type: 'turn_end', reason: 'completed', usage }])
    for (const bad of [null, { inputTokens: 1 }, { ...usage, totalTokens: -1 }, 'x']) {
      expect(end({ response: { stopReason: 'end_turn', usage: bad } })).toEqual([
        { type: 'turn_end', reason: 'completed' },
      ])
    }
  })
})

describe('agent error text', () => {
  it.each([
    ["no access for o'brien@example.com today", 'no access for … today'],
    ['no access for a.b@my_host.example.com today', 'no access for … today'],
    ['no access for ops@corp.ex_ample today', 'no access for … today'],
  ])('leaves no part of an address in %j', (message, shown) => {
    expect(agentText(new Error(message))).toBe(shown)
  })
})
