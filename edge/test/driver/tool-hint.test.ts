import { expect, it } from 'vitest'
import { isDurableRecord } from '@nerveagents/protocol/validate'
import { Translator } from '../../src/driver/acp/translate.js'
import type { DriverEvent } from '../../src/driver/types.js'

const scope = { threadId: 'thread', executionId: 'execution', scopeId: 'scope' }
function start(rawInput: unknown, kind = 'execute') {
  return {
    sessionUpdate: 'tool_call',
    status: 'in_progress',
    toolCallId: 'call',
    title: 'TITLE_MARK',
    kind,
    rawInput,
  }
}
const end = { sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'call' }
function activity(events: DriverEvent[]) {
  expect(JSON.stringify(events)).not.toContain('_MARK')
  const row = events.find((e) => e.type === 'activity')!
  const { summary, callKey } = row
  expect(
    isDurableRecord({
      kind: 'tool_call',
      seq: 1,
      eventId: 'event_1',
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

it.each([
  'git status | tee fixture',
  'git status; git diff',
  'git log && git status',
  'git status\ncat INPUT_MARK',
  'git status > fixture',
  'git status $(pwd)',
  'git status `pwd`',
  'git status # --short',
  'git status \\',
  'git log\u202e',
  'git log ' + 'a'.repeat(65536),
  'go test ./... || true',
  '/bin/bash -lc git log',
  '/bin/sh -c "git log; git show"',
  "/bin/sh -c 'git status' 'git log'",
  'sh -c \'rg -n "term"; pwd\'',
  "sh -c 'git status",
  'sh script.sh',
  'echo git status',
  '/private/git status',
  'make check build',
  'npm build',
  'npm run build-extra',
  'pnpm --filter --help test',
  'pnpm --filter test',
  'pnpm run vitest run',
  'rg --version',
  'rg --files --generate man',
  'go test -h',
  'pytest -h',
  'npx vitest run -h',
  'git status --short -h',
  'rg --generate man',
  'git constructor',
  'git __proto__',
  ['git', 'log', {}],
  ['go', 'test', '\n'],
  ['git log', 'fixture'],
  ['sh', '-c', 'pnpm test && true'],
  ['sh', '-c', 'git status', 'git log'],
  ['sh', '-c', ['git', 'status']],
])('不猜测复合命令、脚本及有歧义输入 %#', (command) => {
  const { preview, ...classification } = read(start({ command }))
  if (preview) expect(Array.from(preview).length).toBeLessThanOrEqual(320)
  expect(classification).toStrictEqual({
    action: 'run_command',
    status: 'running',
    history: 'unknown',
    runtime: 'unknown',
  })
})

it('搜索、目录、文件等均不依据标题、搜索词、位置片段和输出推测命令', () => {
  for (const note of [
    { ...start({ query: 'QUERY_MARK' }, 'search'), title: 'rg QUERY_MARK' },
    { ...start(undefined, 'read'), title: 'List files' },
    { ...start({}, 'execute'), title: 'git log', rawOutput: { command: 'git diff' } },
    { ...start({ command: 'git log' }, 'read'), locations: [{ path: 'FILE_MARK' }] },
    start({ command: 'git status' }, 'search'),
    start({ command: 'git status' }, 'edit'),
    start({ command: 'git status' }, 'other'),
    start({ query: 'QUERY_MARK', action: { type: 'other' } }, 'search'),
    start({ query: 'QUERY_MARK', action: null }, 'search'),
    start({ arguments: { command: 'git status' } }),
    start({ server: 'other', tool: 'github.fetch_file', command: 'git status' }),
    start({ server: 'codex_apps', tool: 'other.fetch_file' }),
    start({ server: 'github', tool: 'constructor' }),
    start({ server: 'github', tool: 'get_issue\n' }),
    start({ server: 'playwright', tool: 'browser_click_extra' }),
    { ...start({ command: 'git log' }), _meta: { is_mcp_tool_call: true } },
  ])
    expect(read(note)).not.toHaveProperty('hint')
})

it.each([
  ['git log -5 --oneline -- sample', 'run_command', 'git_log'],
  [['git', 'diff', '--', 'sample'], 'run_command', 'git_diff'],
  ["bash -lc 'git show HEAD'", 'run_command', 'git_show'],
  ['git branch --all', 'run_command', 'git_branch'],
  ['git add -- sample', 'run_command', 'git_add'],
  ['git commit -m "提交 sample"', 'run_command', 'git_commit'],
  ['git fetch --all', 'run_command', 'git_fetch'],
  ['git checkout sample', 'run_command', 'git_checkout'],
  ['git switch sample', 'run_command', 'git_switch'],
  ['git ls-files', 'run_command', 'git_ls_files'],
  ['git rev-parse HEAD', 'run_command', 'git_rev_parse'],
  ["/bin/bash -lc 'git status --short --branch'", 'git_status', 'git_status_short'],
  [['git', 'status', '-sb'], 'git_status', 'git_status_short'],
  ['git status -s', 'git_status', 'git_status_short'],
  [['/bin/sh', '-c', 'go test -race ./...'], 'run_test', 'go_test'],
  ['pnpm --filter @example/web run test', 'run_test', 'pnpm_test'],
  ['npm test -- sample', 'run_test', 'npm_test'],
  ['cargo test', 'run_test', 'cargo_test'],
  ['pytest -q', 'run_test', 'pytest'],
  ['python3 -m pytest', 'run_test', 'pytest'],
  ['make test', 'run_test', 'make_test'],
  ['make check', 'run_command', 'make_check'],
  ['make build', 'run_command', 'make_build'],
  ['pnpm build', 'run_command', 'pnpm_build'],
  ['npm run build', 'run_command', 'npm_build'],
  ['pnpm run lint', 'run_command', 'pnpm_lint'],
  ['pnpm --filter=@example/web typecheck', 'run_command', 'pnpm_typecheck'],
  ['go build ./...', 'run_command', 'go_build'],
  ['go vet ./...', 'run_command', 'go_vet'],
  ['go fmt ./...', 'run_command', 'go_fmt'],
  ['ls -la', 'run_command', 'ls_files'],
  ['rg --files -g "*.ts"', 'run_command', 'rg_files'],
  ['rg -n "sample" web/src', 'search', 'rg_search'],
  ['grep -r sample src', 'search', 'grep_search'],
  ['vitest run', 'run_test', 'vitest_run'],
  ['pnpm vitest run', 'run_test', 'vitest_run'],
  ['npx vitest run', 'run_test', 'vitest_run'],
  [
    'pnpm --filter @example/web exec vitest run tests/a.ts -t "输入 sample"',
    'run_test',
    'vitest_run',
  ],
] as const)('固定命令分类和单行预览独立保存 %#', (command, action, hint) => {
  const row = activity(new Translator().update(start({ command, cwd: '/DIR_MARK' })))
  expect(row.ref.itemType).toBe('commandExecution')
  expect(row.summary).toStrictEqual({
    action,
    hint,
    preview:
      typeof command === 'string'
        ? command
        : command[0] === '/bin/sh'
          ? "/bin/sh -c 'go test -race ./...'"
          : command.join(' '),
    status: 'running',
    runtime: 'unknown',
    history: 'unknown',
  })
})

it.each([
  'git status',
  'git status --branch',
  'git status -- --short',
  'git status --short --long',
])('不把普通格式和参数路径当成短格式 %#', (command) => {
  const summary = read(start({ command }))
  expect(summary.action).toBe('git_status')
  expect(summary).not.toHaveProperty('hint')
})

it.each([
  ['codex_apps', 'github.fetch_file', 'github_fetch_file'],
  ['codex_apps', 'github.search_code', 'github_search_code'],
  ['github', 'get_issue', 'github_get_issue'],
  ['github', 'list_issues', 'github_list_issues'],
  ['github', 'get_pull_request', 'github_get_pull_request'],
  ['github', 'get_file_contents', 'github_get_file_contents'],
  ['playwright', 'browser_navigate', 'playwright_navigate'],
  ['playwright', 'browser_snapshot', 'playwright_snapshot'],
  ['playwright', 'browser_click', 'playwright_click'],
  ['playwright', 'browser_take_screenshot', 'playwright_screenshot'],
])('只按已知 MCP 服务和工具组合分类 %s %s', (server, tool, hint) => {
  const note = start({ server, tool, arguments: { path: 'PATH_MARK', command: 'git status' } })
  const row = activity(new Translator().update({ ...note, _meta: { is_mcp_tool_call: true } }))
  expect(row.ref.itemType).toBe('mcpToolCall')
  expect(row.summary).toMatchObject({ action: 'external', hint })
})

it('搜索和查看图片仅使用明确的结构信息，不改变原生定位类型', () => {
  for (const rawInput of [
    { query: 'QUERY_MARK', type: 'webSearch', action: null },
    { type: 'webSearch', action: { type: 'openPage', url: 'URL_MARK' } },
    { type: 'webSearch', action: { type: 'findInPage', pattern: 'QUERY_MARK' } },
    { query: 'QUERY_MARK', action: { type: 'search', queries: ['QUERY_MARK'] } },
    { query: 'URL_MARK', action: { type: 'openPage', url: 'URL_MARK' } },
    { query: 'QUERY_MARK', action: { type: 'findInPage', pattern: 'QUERY_MARK' } },
  ]) {
    const row = activity(new Translator().update(start(rawInput, 'search')))
    expect(row.ref).not.toHaveProperty('itemType')
    expect(row.summary).toMatchObject({ action: 'search', hint: 'web_search' })
    expect(row.summary).not.toHaveProperty('preview')
  }
  expect(read(start({ command: 'rg sample' }, 'search'))).toMatchObject({
    action: 'search',
    hint: 'rg_search',
  })
  expect(read(start({ command: 'ls -l' }, 'read'))).toMatchObject({
    action: 'run_command',
    hint: 'ls_files',
  })
  const t = new Translator()
  const image = { ...start({ path: 'FILE_MARK' }, 'read'), name: 'view_image' }
  const row = activity(t.update(image))
  expect(row.ref).not.toHaveProperty('itemType')
  expect(row.summary).toMatchObject({ action: 'other', hint: 'view_image' })
  const changed = activity(t.update({ ...end, kind: 'execute', rawInput: { command: 'git diff' } }))
  expect(changed.summary.action).toBe('run_command')
  expect(changed.summary).not.toHaveProperty('hint')
})

it.each([
  ["/bin/bash -lc 'rg -n term src'", 'rg_search'],
  ["/bin/bash -lc 'grep -r term src'", 'grep_search'],
  ["/bin/bash -lc 'rg -e term -e other src test | head'", undefined],
  ["find src -name '*.ts'", undefined],
] as const)('本地搜索首报就能定位命令，原样保留范围和参数 %#', (command, hint) => {
  const t = new Translator()
  const rawInput = { command, cwd: '/DIR_MARK', commandAction: 'search' }
  const first = activity(t.update(start(rawInput, 'search')))
  expect(first.ref.itemType).toBe('commandExecution')
  expect(first.summary).toMatchObject({ action: 'search', preview: command })
  expect(first.summary.hint).toBe(hint)
  const done = activity(t.update({ ...end, status: 'failed', rawOutput: { exit_code: 1 } }))
  expect(done.callKey).toBe(first.callKey)
  expect(done.summary).toMatchObject({ status: 'failed', preview: command })
})

it.each([
  ['ls', 'ls_files'],
  ['/bin/bash -lc ls', 'ls_files'],
  ["/bin/bash -lc 'ls -al src'", 'ls_files'],
  ["/bin/bash -lc 'rg --files src'", 'rg_files'],
  ['rg --hidden --files src', 'rg_files'],
  ['rg --hidden -- --files', undefined],
  ["find src -type d -name 'a*'", undefined],
  ['rg --files | head -n 5', undefined],
] as const)('列目录保留原命令，复杂操作不猜工具名 %#', (command, hint) => {
  const row = activity(
    new Translator().update(
      start({ command, cwd: '/DIR_MARK', commandAction: 'listFiles' }, 'read'),
    ),
  )
  expect(row.ref.itemType).toBe('commandExecution')
  expect(row.summary).toMatchObject({ action: 'run_command', preview: command })
  expect(row.summary.hint).toBe(hint)
  expect(row.summary).not.toHaveProperty('path')
})

it('本地搜索的类型只认明确的命令，混有网页或第三方参数时不能借用', () => {
  const input = { command: 'rg term', cwd: '/DIR_MARK', commandAction: 'search' }
  for (const rawInput of [
    { ...input, command: '' },
    { ...input, command: undefined },
    { ...input, commandAction: 'other' },
    { ...input, type: 'webSearch', query: 'QUERY_MARK', action: null },
    { ...input, query: 'QUERY_MARK' },
    { ...input, action: { type: 'other' } },
    { ...input, arguments: {} },
  ]) {
    const row = activity(new Translator().update(start(rawInput, 'search')))
    expect(row.ref).not.toHaveProperty('itemType')
    expect(row.summary.hint).not.toBe('rg_search')
    expect(row.summary).not.toHaveProperty('preview')
  }
})

it('网页操作首报尚无动作时即标记类别，完成时不补查询内容', () => {
  const t = new Translator()
  const web = { type: 'webSearch', id: 'call' }
  const first = activity(
    t.update(start({ ...web, query: '', action: { type: 'other' } }, 'search')),
  )
  const done = activity(
    t.update({
      ...end,
      rawInput: {
        ...web,
        query: 'QUERY_MARK',
        action: { type: 'search', queries: ['QUERY_MARK'] },
      },
    }),
  )
  expect(done.callKey).toBe(first.callKey)
  for (const row of [first, done]) {
    expect(row.summary).toMatchObject({ action: 'search', hint: 'web_search' })
    expect(row.summary).not.toHaveProperty('preview')
    expect(row.ref).not.toHaveProperty('itemType')
  }
})

it('网页操作的后续更新不能借搜索标记改成命令', () => {
  const t = new Translator()
  const first = activity(
    t.update(start({ type: 'webSearch', query: '', action: { type: 'other' } }, 'search')),
  )
  const changed = activity(
    t.update({ ...end, kind: 'search', rawInput: { command: 'rg term', commandAction: 'search' } }),
  )
  expect(changed.callKey).toBe(first.callKey)
  expect(changed.ref).not.toHaveProperty('itemType')
  expect(changed.summary).not.toHaveProperty('preview')
})

it('仅首报生成提示，更新、审批、迟到结果不补写或替换，恢复以原行优先', () => {
  const t = new Translator()
  t.begin(scope)
  const first = activity(t.update(start({ command: 'git log' })))
  const after = activity(t.update({ ...end, rawInput: { command: 'git diff' } }))
  expect(after.summary.hint).toBe('git_log')
  expect(after.callKey).toBe(first.callKey)
  const restored = new Translator()
  restored.begin({ ...scope, replayed: true }, [first])
  const row = activity(restored.update(start({ command: 'git diff' })))
  expect(row.summary).toStrictEqual(first.summary)
  expect(row.callKey).toBe(first.callKey)
  const plain = new Translator()
  plain.begin(scope)
  plain.approval({ toolCall: start({ command: 'git status --short' }) })
  const old = activity(plain.update(start({ command: 'sample' })))
  expect(old.summary).not.toHaveProperty('hint')
  plain.boundary()
  const late = activity(plain.late({ ...end, kind: 'execute', rawInput: { command: 'git log' } }))
  expect(late.summary).not.toHaveProperty('hint')
  const previous = new Translator()
  previous.begin({ ...scope, replayed: true }, [old])
  expect(activity(previous.update(start({ command: 'git log' }))).summary).toStrictEqual(
    old.summary,
  )
  expect(read({ ...end, kind: 'execute', rawInput: { command: 'git log' } })).not.toHaveProperty(
    'hint',
  )
})
