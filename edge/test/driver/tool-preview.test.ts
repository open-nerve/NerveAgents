import { expect, it } from 'vitest'
import { isDurableRecord } from '@nerveagents/protocol/validate'
import { Translator } from '../../src/driver/acp/translate.js'
import type { DriverEvent } from '../../src/driver/types.js'

const scope = { threadId: 'thread', executionId: 'execution', scopeId: 'scope' }
const start = (rawInput: unknown, kind = 'execute') => ({
  sessionUpdate: 'tool_call',
  status: 'in_progress',
  toolCallId: 'call',
  kind,
  title: 'TITLE_MARK',
  rawInput,
})
const end = { sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed' }

function activity(events: DriverEvent[]) {
  expect(JSON.stringify(events)).not.toContain('_MARK')
  const row = events.find((e) => e.type === 'activity')!
  const { summary, callKey } = row
  expect(
    isDurableRecord({
      kind: 'tool_call',
      seq: 1,
      eventId: 'event',
      turnId: 'turn',
      at: '2026-12-30T00:00:00.000Z',
      body: { callKey, summary },
    }),
  ).toBe(true)
  return row
}

function read(note: object) {
  return activity(new Translator().update(note)).summary
}

const sample = "/bin/bash -lc 'ls -a; head -100 README* | head -120'"
it.each([
  [sample, sample],
  ['rg -n "password" src/', 'rg -n "password" src/'],
  ['curl https://example.invalid/api', 'curl https://example.invalid/api'],
  ['cat .env.example', 'cat .env.example'],
  [['tool', '--password', 'two words_MARK', '-v'], "tool --password '***' -v"],
  ['git log ' + 'x '.repeat(200) + '--password=fixture_MARK', 'git log ' + 'x '.repeat(155) + 'x…'],
  ['command --password=' + 'x'.repeat(350) + '_MARK --ok', 'command --password=*** --ok'],
  ['tool --token=fixture_MARK\nsecond_MARK', 'tool --token=***…'],
  [['/bin/bash', '-lc', 'ls -a; head -100 README* | head -120'], sample],
  ['git log --oneline -5 -- src', 'git log --oneline -5 -- src'],
  ['git status   --short', 'git status   --short'],
  [['go', 'test', '-run', '^Test.*$', './...'], "go test -run '^Test.*$' ./..."],
  [['printf', '%s', "a'b", ''], "printf %s 'a'\\''b' ''"],
  [['rg', '-n', '两个  词', 'src'], "rg -n '两个  词' src"],
  ['echo one\nsecond_MARK', 'echo one…'],
  ['echo one\rsecond_MARK', 'echo one…'],
  ['echo one\r\nsecond_MARK', 'echo one…'],
  [['sh', '-c', 'echo one\nsecond_MARK'], "sh -c 'echo one…"],
  ['😀'.repeat(320), '😀'.repeat(320)],
  ['😀'.repeat(321), '😀'.repeat(319) + '…'],
  ['😀'.repeat(16384), '😀'.repeat(319) + '…'],
] as const)(
  '保留命令参数和复合命令，参数数组按字面量引用，首行按码点裁剪 %#',
  (command, expected) => {
    const summary = read(start({ command, cwd: '/ROOT_MARK' }))
    expect(summary.preview).toBe(expected)
  },
)

it.each([
  '',
  '  ',
  '\nsecond_MARK',
  [],
  [''],
  ['', 'ls'],
  ['  ', 'ls'],
  ['ls', null],
  ['ls', { command: 'nested_MARK' }],
  ['git', ['status']],
  {},
  null,
  1,
  'ls\u0000',
  'git log\u202e',
  'echo \ufffd',
  'echo \ud800',
  'git log ' + '文'.repeat(22000),
  ['git', 'log', '文'.repeat(22000)],
  'git log ' + 'x '.repeat(200) + '\u202e',
])('非法输入、过大输入或完整首行不安全时不取预览 %#', (command) => {
  expect(read(start({ command }))).not.toHaveProperty('preview')
})

it('只接受结构化命令，网页搜索、文件、审批、输出和委派内容不能借用', () => {
  expect(read(start({ command: 'rg -n term src' }, 'search'))).toMatchObject({
    action: 'search',
    hint: 'rg_search',
    preview: 'rg -n term src',
  })
  expect(read(start({ command: 'git log --password=fixture_MARK' }))).toStrictEqual({
    action: 'run_command',
    hint: 'git_log',
    preview: 'git log --password=***',
    status: 'running',
    runtime: 'unknown',
    history: 'unknown',
  })
  const input = { command: 'COMMAND_MARK' }
  for (const note of [
    { ...start({}, 'execute'), title: 'git log', rawOutput: input },
    { ...start(undefined, 'search'), title: 'Search for QUERY_MARK' },
    start({ ...input, query: 'QUERY_MARK', type: 'webSearch', action: null }, 'search'),
    start({ ...input, query: 'QUERY_MARK', action: { type: 'search' } }, 'search'),
    start({ ...input, action: { type: 'openPage' } }, 'search'),
    start({ arguments: input }),
    { ...start(input), _meta: { is_mcp_tool_call: true } },
    { ...start(input, 'read'), locations: [{ path: 'PATH_MARK' }] },
    { ...start(input, 'other'), name: 'spawn_agent' },
    { ...start(input, 'read'), name: 'view_image' },
    start(input, 'edit'),
    start(input, 'other'),
    { ...end, kind: 'execute', rawInput: input },
  ])
    expect(read(note)).not.toHaveProperty('preview')
})

it('外部工具只保留合法服务和工具标识，绝不取参数、命令或结果', () => {
  const mcp = (server: unknown, tool: unknown) =>
    read({
      ...start({ server, tool, arguments: { query: 'ARG_MARK' }, command: 'COMMAND_MARK' }),
      _meta: { is_mcp_tool_call: true },
      rawOutput: 'OUTPUT_MARK',
    })
  expect(mcp('codex_apps', 'github.fetch_file')).toMatchObject({
    action: 'external',
    hint: 'github_fetch_file',
    preview: 'codex_apps: github.fetch_file',
  })
  expect(mcp('other-service', 'use.record_17').preview).toBe('other-service: use.record_17')
  for (const bad of [
    undefined,
    {},
    '',
    ' ',
    'tool name',
    'a/b',
    'a:b',
    'x\n',
    '-name',
    '.name',
    'a'.repeat(129),
  ]) {
    expect(mcp(bad, 'test')).not.toHaveProperty('preview')
    expect(mcp('test', bad)).not.toHaveProperty('preview')
  }
})

it('仅首报决定预览，重放沿用原行，不从历史或更新回填', () => {
  const t = new Translator()
  t.begin(scope)
  t.approval({ toolCall: start({ command: 'APPROVAL_MARK' }) })
  const first = activity(t.update(start({ command: sample })))
  expect(first.summary.preview).toBe(sample)
  expect(activity(t.update({ ...end, rawInput: { command: 'UPDATE_MARK' } })).summary.preview).toBe(
    sample,
  )
  const replay = new Translator()
  replay.begin({ ...scope, replayed: true }, [first])
  expect(activity(replay.update(start({ command: 'HISTORY_MARK' }))).summary).toStrictEqual(
    first.summary,
  )
  const unknown = new Translator()
  unknown.begin({ ...scope, replayed: true })
  expect(activity(unknown.update(start({ command: 'HISTORY_MARK' }))).summary).not.toHaveProperty(
    'preview',
  )
  const empty = new Translator()
  empty.begin(scope)
  const original = activity(empty.update(start({})))
  expect(
    activity(empty.update({ ...end, kind: 'execute', rawInput: { command: sample } })).summary,
  ).not.toHaveProperty('preview')
  const old = new Translator()
  old.begin({ ...scope, replayed: true }, [original])
  const restored = activity(old.update(start({ command: sample })))
  expect(restored.callKey).toBe(original.callKey)
  expect(restored.summary).not.toHaveProperty('preview')
})
