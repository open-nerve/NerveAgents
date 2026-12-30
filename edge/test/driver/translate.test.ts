import { Buffer } from 'node:buffer'
import process from 'node:process'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { RequestError } from '@agentclientprotocol/sdk'
import { agentText, cliExit, Translator } from '../../src/driver/acp/translate.js'

const chunk = (text: string, messageId?: string) => ({
  sessionUpdate: 'agent_message_chunk',
  ...(messageId !== undefined && { messageId }),
  content: { type: 'text', text },
})
const delta = (messageId: unknown, text: string) => ({ type: 'message_delta', messageId, text })
const done = (messageId: unknown) => ({ type: 'message_done', messageId })
const tool = { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run', kind: 'execute' }
const completed = { response: { stopReason: 'end_turn' } }
/** 用户会看到的审批 */
const ask = (t: Translator, toolCall: object, around: object = {}) =>
  t.approval({ sessionId: 's1', toolCall, options: [], ...around }).shown!
const json = (value: unknown) => JSON.stringify(value, null, 2)
// 真实适配器给每处改动的标记
const [add, update, remove] = ['add', 'update', 'delete'].map((kind) => ({ _meta: { kind } }))

describe('message boundaries', () => {
  it('ends a message when the next one, a tool call or the turn comes', () => {
    const t = new Translator()
    expect(t.update(chunk('a', 'm1'))).toEqual([delta('m1', 'a')])
    expect(t.update(chunk('b', 'm2'))).toEqual([done('m1'), delta('m2', 'b')])
    expect(t.update(tool)).toEqual([done('m2'), expect.objectContaining({ type: 'activity' })])
    t.update(chunk('c', 'm3'))
    expect(t.turnEnd(completed)).toMatchObject([
      done('m3'),
      { type: 'activity', summary: { status: 'unknown' } },
      { type: 'turn_end', reason: 'completed' },
    ])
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
  it('does not turn an isolated progress update into a call', () => {
    const t = new Translator()
    expect(t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't9' })).toEqual([])
  })

  it('only emits changes to the summary, keeping the first terminal result', () => {
    const t = new Translator()
    t.update(tool)
    const change = { sessionUpdate: 'tool_call_update', toolCallId: 't1' }
    expect(t.update({ ...change, status: 'completed' })).toMatchObject([
      { summary: { status: 'succeeded' } },
    ])
    expect(t.update({ ...change, status: 'odd', title: 'PRIVATE_TITLE' })).toEqual([])
    expect(t.update({ ...change, status: 'in_progress' })).toEqual([])
  })

  it('builds the approval detail from the accumulated call and the request', () => {
    const t = new Translator()
    const diff = { type: 'diff', path: '/w/a', oldText: 'old', newText: 'new', ...update }
    t.update({ ...tool, kind: 'edit', content: [{ type: 'mystery' }, diff, null] })
    t.update(chunk('a', 'm1'))
    const yes = { optionId: 'yes', name: 'Yes', kind: 'allow_once' }
    const toolCall = { toolCallId: 't1', title: 'Edit a' }
    expect(t.approval({ sessionId: 's1', toolCall, options: [yes] })).toEqual({
      events: [done('m1')],
      callKey: expect.any(String),
      shown: {
        toolKind: 'edit',
        title: 'Edit a',
        detail: { diffs: [{ path: '/w/a', oldText: 'old', newText: 'new' }] },
        options: [{ optionId: 'yes', kind: 'allow_once', label: 'Yes' }],
      },
    })
    expect(ask(t, { toolCallId: 't2', rawInput: { command: 'ls', cwd: '/w' } }).detail).toEqual({
      command: 'ls',
      cwd: '/w',
    })
    const note = { type: 'content', content: { type: 'text', text: 'why' } }
    expect(ask(t, { toolCallId: 't1', content: [note] }).detail.diffs).toHaveLength(1)
    expect(ask(t, { toolCallId: 't3', title: 'Network' })).toEqual({
      ...{ toolKind: 'other', title: 'Network', detail: {}, options: [] },
    })
  })

  it('shows the files of the call and of the request that no change is shown for, once', () => {
    const t = new Translator()
    const diff = (path: string) => ({ type: 'diff', path, oldText: null, newText: 'x', ...add })
    const at = (...paths: string[]) => ({ locations: paths.map((path) => ({ path })) })
    t.update({ ...tool, content: [diff('/a')], ...at('/a', '/b', '/b') })
    expect(ask(t, { toolCallId: 't1' }).detail.paths).toEqual(['/b'])
    expect(ask(t, { toolCallId: 't1', ...at('/c', '/b', '/a') }).detail.paths).toEqual(['/b', '/c'])
    // 请求自己带的改动，和之前的合起来
    const own = ask(t, { toolCallId: 't1', content: [diff('/c')], ...at('/c') }).detail
    expect(own).toMatchObject({ diffs: [{ path: '/a' }, { path: '/c' }], paths: ['/b'] })
    // 请求不改攒下的
    expect(ask(t, { toolCallId: 't1' }).detail.paths).toEqual(['/b'])
    // 后来的更新换掉整份
    t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', ...at('/d') })
    expect(ask(t, { toolCallId: 't1' }).detail.paths).toEqual(['/d'])
    // 这一份里没有路径可显示
    expect(ask(t, { toolCallId: 't2', ...at() }).detail).toEqual({})
  })

  it('does not show the output of a tool as part of the request', () => {
    const t = new Translator()
    t.update({ ...tool, rawInput: { command: 'ls' } })
    const output = { type: 'content', content: { type: 'text', text: 'the output' } }
    const more = { rawOutput: { exit_code: 0 }, content: [output] }
    t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', ...more })
    expect(ask(t, { toolCallId: 't1' }).detail).toEqual({ command: 'ls' })
  })

  it('shows the input of the call unless the request has its own', () => {
    const t = new Translator()
    t.update({ ...tool, rawInput: { command: 'ls', cwd: '/w', first: 1 } })
    const other = (rawInput?: unknown) =>
      ask(t, { toolCallId: 't1', ...(rawInput !== undefined && { rawInput }) }).detail
    expect(other()).toEqual({ command: 'ls', cwd: '/w', otherInput: '{\n  "first": 1\n}' })
    expect(other(null)).toEqual(other())
    expect(other({ second: 2 }).otherInput).toBe('{\n  "second": 2\n}')
    expect(other({})).toEqual({ command: 'ls', cwd: '/w' })
    expect(other()).toEqual(other(null))
  })

  it.each([
    ['read', 'read'],
    ['read', 'listFiles'],
    ['search', 'search'],
  ])('概览补充的 %s / %s 输入不能变成同号审批的参数', (kind, commandAction) => {
    const t = new Translator()
    const rawInput = { command: 'rg term src', cwd: '/overview', commandAction }
    const file = commandAction === 'read'
    const paths = file ? { paths: ['/work/file'] } : {}
    const [row] = t.update({
      ...tool,
      kind,
      rawInput,
      ...(file && { locations: [{ path: '/work/file' }] }),
    })
    if (row?.type !== 'activity') throw new Error('missing tool call')
    if (!file) expect(row.summary.preview).toBe(rawInput.command)
    expect(row.ref.itemType).toBe('commandExecution')

    const toolCall = { toolCallId: 't1', kind: 'execute', title: 'Allow' }
    expect(t.approval({ toolCall })).toMatchObject({ callKey: row.callKey })
    expect(ask(t, toolCall).detail).toStrictEqual(paths)
    const extra = { additionalPermissions: { network: { enabled: true } } }
    expect(ask(t, { ...toolCall, rawInput: extra }).detail).toStrictEqual({
      ...paths,
      otherInput: json(extra),
    })
    const own = { command: 'ls -a', cwd: '/work' }
    expect(ask(t, { ...toolCall, rawInput: own }).detail).toStrictEqual({ ...paths, ...own })
    expect(ask(t, { ...toolCall, rawInput: { command: 'ls' } }).detail).toStrictEqual({
      ...paths,
      command: 'ls',
    })
    t.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      rawInput: { ...rawInput, ...extra },
    })
    expect(ask(t, toolCall).detail).toStrictEqual({ ...paths, otherInput: json(extra) })
  })

  it('审批自身的参数和未加概览标记的旧调用仍然原样可见', () => {
    const t = new Translator()
    const toolCall = { toolCallId: 't1' }
    const original = { command: 'rg term', cwd: '/work' }
    t.update({ ...tool, kind: 'search', rawInput: original })
    expect(ask(t, toolCall).detail).toStrictEqual(original)
    const extra = { commandAction: 'custom', paths: ['sample'] }
    expect(ask(t, { ...toolCall, rawInput: { ...original, ...extra } }).detail).toStrictEqual({
      ...original,
      otherInput: json(extra),
    })
  })

  it('外部工具的同名参数不是本地命令补充字段', () => {
    const t = new Translator()
    const own = { command: 'sample', cwd: '/work' }
    const args = { server: 'sample', tool: 'lookup', commandAction: 'search' }
    t.update({ ...tool, kind: 'search', rawInput: { ...own, ...args } })
    expect(ask(t, { toolCallId: 't1' }).detail).toStrictEqual({
      ...own,
      otherInput: json(args),
    })
  })

  it.each<[string, object, object]>([
    ['input that is not an object', { rawInput: ['rm', 1] }, { otherInput: '[\n  "rm",\n  1\n]' }],
    ['an empty directory', { rawInput: { cwd: '' } }, { otherInput: '{\n  "cwd": ""\n}' }],
    ['a single item of content', { content: { type: 'x' } }, { notes: ['{\n  "type": "x"\n}'] }],
    [
      'a change whose old content is not a text',
      { content: [{ type: 'diff', path: '/a', oldText: 5, newText: '', ...update }] },
      { notes: [expect.stringContaining('"oldText": 5') as string] },
    ],
    [
      'the deletion of something without a path',
      { content: [{ type: 'diff', oldText: '', newText: '', ...remove }] },
      { notes: [json({ type: 'diff', oldText: '', newText: '', deleted: true })] },
    ],
    [
      'a change without a path',
      { content: [{ type: 'diff', path: '', oldText: null, newText: 'n', ...add }] },
      { notes: [expect.stringContaining('"newText": "n"') as string] },
    ],
    [
      'a place that is not a path',
      { locations: [{ uri: 'file:///a' }, '/b', { path: '/c' }] },
      { paths: ['/c'], notes: ['{\n  "uri": "file:///a"\n}', '"/b"'] },
    ],
  ])('does not drop what it cannot read: %s', (_name, request, detail) => {
    expect(ask(new Translator(), { toolCallId: 't1', ...request }).detail).toEqual(detail)
  })

  it('leaves out an empty text, the place of a terminal and the name of the tool', () => {
    const content = [
      { type: 'terminal', terminalId: 'c1' },
      { type: 'content', content: { type: 'text', text: '' } },
    ]
    const request = { toolCallId: 't1', name: 'shell', status: 'pending', content }
    expect(ask(new Translator(), request).detail).toEqual({})
  })

  it('leaves out options that cannot be chosen', () => {
    const options = [
      { optionId: 'a', name: 'Yes', kind: 'allow_once' },
      { optionId: 'b', name: 'Later', kind: 'ask_later' },
      { optionId: '', name: 'Empty', kind: 'reject_once' },
      null,
    ]
    const shown = ask(new Translator(), {}, { options })
    expect(shown).toMatchObject({ detail: {}, options: [{ optionId: 'a', label: 'Yes' }] })
    expect(ask(new Translator(), {}, { options: undefined }).options).toEqual([])
  })

  it('tells the deletion of a file from emptying it', () => {
    const t = new Translator()
    const change = (path: string, oldText: string) => ({ type: 'diff', path, oldText, newText: '' })
    const [gone, empty, emptied] = [change('/gone', 'bye'), change('/empty', ''), change('/e', 'x')]
    const content = [
      { ...gone, ...remove },
      { ...emptied, ...update },
    ]
    t.update({ ...tool, content })
    expect(ask(t, { toolCallId: 't1', content: [{ ...empty, ...remove }] }).detail).toEqual({
      diffs: [
        { path: '/gone', oldText: 'bye', newText: '', deleted: true },
        { path: '/e', oldText: 'x', newText: '' },
        { path: '/empty', oldText: '', newText: '', deleted: true },
      ],
    })
  })

  it('adds the changes of the request to the earlier ones, each of them once', () => {
    const t = new Translator()
    const change = (newText: string) => ({
      ...{ type: 'diff', path: '/a', oldText: 'a', newText, ...update },
    })
    const odd = { type: 'diff', path: '/odd', ...update }
    // 同一个文件里两处一样的改动，是两处
    t.update({ ...tool, content: [change('b'), change('b'), odd] })
    const request = { toolCallId: 't1', content: [change('b'), odd, change('c')] }
    const { diffs, notes } = ask(t, request).detail
    expect(diffs?.map(({ newText }) => newText)).toEqual(['b', 'b', 'c'])
    expect(notes).toEqual([json({ type: 'diff', path: '/odd' })])
  })

  it('shows what it cannot read in the changes and places of the earlier call', () => {
    const t = new Translator()
    const output = { type: 'content', content: { type: 'text', text: 'the output' }, more: 1 }
    const odd = { type: 'diff', path: '/a', newText: 5 }
    const good = { type: 'diff', path: '/b', oldText: null, newText: 'b' }
    const content = [
      output,
      { type: 'mystery' },
      { ...odd, ...add },
      { ...good, ...add, mode: 777 },
    ]
    t.update({ ...tool, content, locations: [{ uri: 'file:///c' }] })
    const why = { type: 'content', content: { type: 'text', text: 'why' } }
    expect(ask(t, { toolCallId: 't1', content: [why] }).detail).toEqual({
      diffs: [{ path: '/b', oldText: null, newText: 'b' }],
      notes: [
        ...['why', json(odd), json({ type: 'diff', path: '/b', mode: 777 })],
        json({ uri: 'file:///c' }),
      ],
    })
  })

  const block = { type: 'text', text: 'why' }
  const place = { path: '/a', line: 7 }
  const yes = { optionId: 'yes', name: 'Yes', kind: 'allow_once' }
  const change = { type: 'diff', path: '/a', oldText: null, newText: 'n' }
  const terminal = { type: 'terminal', terminalId: 'c1' }

  it.each<[string, object, object, unknown]>([
    [
      'a place',
      { locations: [{ ...place, recursive: true }] },
      {},
      { path: '/a', recursive: true },
    ],
    [
      'the line of a place',
      { locations: [{ path: '/a', line: 'all' }] },
      {},
      { path: '/a', line: 'all' },
    ],
    [
      'a change',
      { content: [{ ...change, mode: 777 }] },
      {},
      { type: 'diff', path: '/a', mode: 777 },
    ],
    [
      'an item with a text',
      { content: [{ type: 'content', content: block, scope: 'all' }] },
      {},
      { type: 'content', scope: 'all' },
    ],
    [
      'a text',
      { content: [{ type: 'content', content: { ...block, annotations: { priority: 1 } } }] },
      {},
      { type: 'text', annotations: { priority: 1 } },
    ],
    [
      'a terminal',
      { content: [{ ...terminal, root: true }] },
      {},
      { type: 'terminal', root: true },
    ],
    ['an option', {}, { options: [{ ...yes, scope: 'all' }] }, { optionId: 'yes', scope: 'all' }],
    ['the call', { grants: ['root'], forever: null }, {}, { grants: ['root'], forever: null }],
    ['a title that is not a text', { title: ['Run'] }, {}, { title: ['Run'] }],
    ['the request', {}, { scope: 'all' }, { scope: 'all' }],
    ['a call that is not an object', {}, { toolCall: 'rm' }, { toolCall: 'rm' }],
  ])('shows an unknown field: %s', (_name, toolCall, around, note) => {
    const { detail } = ask(new Translator(), toolCall, around)
    expect(detail.notes?.filter((shown) => shown !== 'why')).toEqual([json(note)])
  })

  it('does not show the marks of the adapter, and all of the input', () => {
    const _meta = { mark: 1 }
    const toolCall = {
      ...{ toolCallId: 't1', title: null, status: null, _meta, rawInput: { _meta } },
      content: [
        { type: 'content', content: { ...block, _meta }, _meta },
        { ...change, _meta },
        { ...terminal, _meta },
        { type: 'mystery', parts: [{ _meta, part: 1 }], _meta },
      ],
      locations: [
        { ...place, _meta },
        { path: '/b', line: null },
      ],
    }
    const around = { options: [{ ...yes, _meta }], _meta }
    expect(ask(new Translator(), toolCall, around).detail).toEqual({
      diffs: [{ path: '/a', oldText: null, newText: 'n' }],
      paths: ['/b'],
      notes: ['why', json({ type: 'mystery', parts: [{ part: 1 }] })],
      otherInput: json({ _meta }),
    })
  })

  it('has nothing to show for what cannot be written as text', () => {
    const t = new Translator()
    const deep: unknown = JSON.parse('['.repeat(20_000) + ']'.repeat(20_000))
    t.update(chunk('a', 'm1'))
    for (const toolCall of [{ rawInput: { deep } }, { content: [deep] }, { deep }]) {
      const { shown, events } = t.approval({ toolCall, options: [yes] })
      expect(shown).toBeUndefined()
      expect(events).toEqual(toolCall.rawInput ? [done('m1')] : [])
    }
    expect(ask(t, { title: 'Next' }).title).toBe('Next')
  })
})

describe('a finished tool call', () => {
  const edit = (id: string, text: string) => ({
    ...{ ...tool, toolCallId: id, kind: 'edit', title: 'Edit', rawInput: { text } },
    content: [{ type: 'diff', path: '/w/a', oldText: text, newText: text, ...update }],
    locations: [{ path: '/w/a' }],
  })
  const end = (toolCallId: string, status: string) => ({
    ...{ sessionUpdate: 'tool_call_update', toolCallId, status },
  })

  it.each(['completed', 'failed'])('clears its approval data: %s', (status) => {
    const t = new Translator()
    t.update(edit('t1', 'x'))
    expect(ask(t, { toolCallId: 't1' }).detail).not.toEqual({})
    t.update(end('t1', status))
    expect(t.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1' })).toEqual([])
    // 适配器自己这时也忘了它的内容，不会再为它问；真问了，也只有请求自己带的
    expect(ask(t, { toolCallId: 't1' })).toMatchObject({ toolKind: 'other', title: '' })
    expect(ask(t, { toolCallId: 't1' }).detail).toEqual({})
  })

  it('does not hold on to the contents of files until the turn ends', () => {
    setFlagsFromString('--expose-gc')
    const collect = runInNewContext('gc') as () => void
    const heapMiB = () => {
      collect()
      return process.memoryUsage().heapUsed / 1024 / 1024
    }
    const t = new Translator()
    const before = heapMiB()
    // 每次都是新的一份，都留着的话是 60 × 0.5 MiB
    const content = () => Buffer.alloc(512 * 1024, 'x').toString('latin1')
    for (let i = 0; i < 60; i++) {
      t.update(edit(`t${i}`, content()))
      t.update(end(`t${i}`, 'completed'))
      // 结束之后才来的内容，也不留
      t.update({ ...edit(`t${i}`, content()), sessionUpdate: 'tool_call_update' })
    }
    expect(heapMiB() - before).toBeLessThan(10)
    // 用着它，免得连它一起回收了
    expect(t.boundary()).toEqual([])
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

describe('a CLI that is gone', () => {
  const failure = (code: number, data?: unknown) => new RequestError(code, 'a secret path', data)

  it('is told by the code only, in our own words', () => {
    const data = { exitCode: null, signal: 'SIGTERM', message: 'a secret path' }
    expect(cliExit(failure(1001, data))).toBe('agent CLI exited (signal SIGTERM)')
    expect(agentText(failure(1001, data))).toBe('agent CLI exited (signal SIGTERM)')
    expect(cliExit(failure(1001))).toBe('agent CLI exited (unknown)')
    for (const signal of ['toString', 'SIGNOTHING', 9]) {
      expect(cliExit(failure(1001, { exitCode: 1.5, signal }))).toBe('agent CLI exited (unknown)')
    }
    expect(cliExit(failure(-32603, data))).toBeUndefined()
    expect(cliExit(Object.assign(new Error('x'), { code: 1001 }))).toBeUndefined()
  })
})
