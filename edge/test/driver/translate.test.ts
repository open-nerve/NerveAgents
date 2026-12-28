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

  it('shows the files of the call and of the request that no change is shown for, once', () => {
    const t = new Translator()
    const diff = (path: string) => ({ type: 'diff', path, oldText: null, newText: 'x' })
    const at = (...paths: string[]) => ({ locations: paths.map((path) => ({ path })) })
    t.update({ ...tool, content: [diff('/a')], ...at('/a', '/b', '/b') })
    expect(t.approval({ toolCallId: 't1' }).detail.paths).toEqual(['/b'])
    expect(t.approval({ toolCallId: 't1', ...at('/c', '/b', '/a') }).detail.paths).toEqual([
      '/b',
      '/c',
    ])
    // 请求自己带了改动，就只显示它的
    const own = t.approval({ toolCallId: 't1', content: [diff('/c')], ...at('/c') }).detail
    expect(own).toMatchObject({ diffs: [{ path: '/c' }], paths: ['/a', '/b'] })
    // 请求不改攒下的
    expect(t.approval({ toolCallId: 't1' }).detail.paths).toEqual(['/b'])
    // 后来的更新换掉整份
    t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', ...at('/d') })
    expect(t.approval({ toolCallId: 't1' }).detail.paths).toEqual(['/d'])
    // 这一份里没有路径可显示
    expect(t.approval({ toolCallId: 't2', ...at() }).detail).toEqual({})
  })

  it('does not show the output of a tool as part of the request', () => {
    const t = new Translator()
    t.update({ ...tool, rawInput: { command: 'ls' } })
    const output = { type: 'content', content: { type: 'text', text: 'the output' } }
    const more = { rawOutput: { exit_code: 0 }, content: [output] }
    t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', ...more })
    expect(t.approval({ toolCallId: 't1' }).detail).toEqual({ command: 'ls' })
  })

  it('shows the input of the call unless the request has its own', () => {
    const t = new Translator()
    t.update({ ...tool, rawInput: { command: 'ls', cwd: '/w', first: 1 } })
    const other = (rawInput?: unknown) =>
      t.approval({ toolCallId: 't1', ...(rawInput !== undefined && { rawInput }) }).detail
    expect(other()).toEqual({ command: 'ls', cwd: '/w', otherInput: '{\n  "first": 1\n}' })
    expect(other(null)).toEqual(other())
    expect(other({ second: 2 }).otherInput).toBe('{\n  "second": 2\n}')
    expect(other({})).toEqual({ command: 'ls', cwd: '/w' })
    expect(other()).toEqual(other(null))
  })

  it.each<[string, object, object]>([
    ['input that is not an object', { rawInput: ['rm', 1] }, { otherInput: '[\n  "rm",\n  1\n]' }],
    ['an empty directory', { rawInput: { cwd: '' } }, { otherInput: '{\n  "cwd": ""\n}' }],
    ['a single item of content', { content: { type: 'x' } }, { notes: ['{\n  "type": "x"\n}'] }],
    [
      'a change whose old content is not a text',
      { content: [{ type: 'diff', path: '/a', oldText: 5, newText: '' }] },
      { notes: [expect.stringContaining('"oldText": 5') as string] },
    ],
    [
      'a change without a path',
      { content: [{ type: 'diff', path: '', oldText: null, newText: 'n' }] },
      { notes: [expect.stringContaining('"newText": "n"') as string] },
    ],
    [
      'a place that is not a path',
      { locations: [{ uri: 'file:///a' }, '/b', { path: '/c' }] },
      { paths: ['/c'], notes: ['{\n  "uri": "file:///a"\n}', '"/b"'] },
    ],
  ])('does not drop what it cannot read: %s', (_name, request, detail) => {
    expect(new Translator().approval({ toolCallId: 't1', ...request }).detail).toEqual(detail)
  })

  it('leaves out an empty text, the place of a terminal and the name of the tool', () => {
    const content = [
      { type: 'terminal', terminalId: 'c1' },
      { type: 'content', content: { type: 'text', text: '' } },
    ]
    const request = { toolCallId: 't1', name: 'shell', status: 'pending', content }
    expect(new Translator().approval(request).detail).toEqual({})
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
