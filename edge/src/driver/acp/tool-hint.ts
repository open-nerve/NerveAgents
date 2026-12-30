// 仅在新行首报时按固定词表细分动作。不能将输入、标题或截断后的文字当提示。
import type { ToolAction, ToolHint, ToolSummary } from '@nerveagents/protocol'
import { localSearchInput } from './tool-summary.js'
import { isRecord } from './wire.js'

type Label = Pick<ToolSummary, 'action' | 'hint'>
const github = new Map<string, ToolHint>([
  ['fetch_file', 'github_fetch_file'],
  ['search_code', 'github_search_code'],
  ['get_issue', 'github_get_issue'],
  ['list_issues', 'github_list_issues'],
  ['get_pull_request', 'github_get_pull_request'],
  ['get_file_contents', 'github_get_file_contents'],
])
const playwright = new Map<string, ToolHint>([
  ['browser_navigate', 'playwright_navigate'],
  ['browser_snapshot', 'playwright_snapshot'],
  ['browser_click', 'playwright_click'],
  ['browser_take_screenshot', 'playwright_screenshot'],
])

function integration(server: unknown, tool: unknown) {
  if (typeof tool !== 'string' || tool.length > 64) return
  if (server === 'github') return github.get(tool)
  if (server === 'codex_apps' && tool.startsWith('github.')) return github.get(tool.slice(7))
  if (server === 'playwright') return playwright.get(tool)
}

const commands = new Map<string, ToolHint>([
  ['git log', 'git_log'],
  ['git diff', 'git_diff'],
  ['git show', 'git_show'],
  ['git branch', 'git_branch'],
  ['git add', 'git_add'],
  ['git commit', 'git_commit'],
  ['git fetch', 'git_fetch'],
  ['git checkout', 'git_checkout'],
  ['git switch', 'git_switch'],
  ['git ls-files', 'git_ls_files'],
  ['git rev-parse', 'git_rev_parse'],
  ['make check', 'make_check'],
  ['make build', 'make_build'],
  ['pnpm build', 'pnpm_build'],
  ['npm build', 'npm_build'],
  ['pnpm lint', 'pnpm_lint'],
  ['pnpm typecheck', 'pnpm_typecheck'],
  ['go build', 'go_build'],
  ['go vet', 'go_vet'],
  ['go fmt', 'go_fmt'],
])
const tests = new Map<string, ToolHint>([
  ['go test', 'go_test'],
  ['pnpm test', 'pnpm_test'],
  ['npm test', 'npm_test'],
  ['cargo test', 'cargo_test'],
  ['make test', 'make_test'],
  ['vitest run', 'vitest_run'],
])

// 只认简单的直接调用和 Codex 常见的单层 shell 包裹。拒绝脚本、重定向、
// 替换、转义和复合操作，即使其中一部分看起来像受支持的命令。
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\\;|&()<>\u0060$#{}]/u
const shell = /^(?:(?:\/usr)?\/bin\/)?(?:bash|zsh|sh)$/u
function simple(text: string) {
  const line = text.replace(/ +/g, ' ').replace(/^ | $/g, '')
  const tokens = line.match(/"[^"]*"|'[^']*'|[^ "'\s]+/gu)
  if (tokens && tokens.length <= 256 && tokens.join(' ') === line) return tokens
}

function words(command: unknown) {
  if (typeof command === 'string') {
    if (command.length > 4096 || unsafe.test(command)) return
    const tokens = simple(command)
    if (!tokens || !shell.test(tokens[0]!)) return tokens
    const [, , body] = tokens
    if (tokens.length !== 3 || !/^-l?c$/.test(tokens[1]!) || !body) return
    // 单个词无需引号，Codex 会原样报告 /bin/bash -lc ls。
    return /^['"]/.test(body) ? simple(body.slice(1, -1)) : [body]
  }
  if (!Array.isArray(command) || !command.length || command.length > 256) return
  const args: string[] = []
  let budget = 4096
  for (const part of command as unknown[]) {
    if (typeof part !== 'string' || part.length > budget || unsafe.test(part)) return
    budget -= part.length
    args.push(part)
  }
  if (!shell.test(args[0]!)) return args
  if (args.length === 3 && /^-l?c$/.test(args[1]!)) return simple(args[2]!)
}

function classify(tokens: string[], listFiles: boolean): Label | undefined {
  const [program, verb, ...args] = tokens
  if (!program || tokens.includes('--help') || tokens.includes('--version')) return
  if (program !== 'grep' && tokens.includes('-h')) return
  if (program === 'git' && verb === 'status') {
    const options = args.includes('--') ? args.slice(0, args.indexOf('--')) : args
    const short =
      options.some((s) => /^(?:--short|-s|-sb|-bs)$/.test(s)) &&
      !options.some((s) => /^--(?:no-short|long|porcelain)/.test(s))
    return { action: 'git_status', ...(short && { hint: 'git_status_short' }) }
  }
  if (program === 'ls') return { action: 'run_command', hint: 'ls_files' }
  if (
    program === 'rg' &&
    tokens.some((s) => /^--(?:generate|type-list|pcre2-version)(?:=|$)/.test(s))
  )
    return
  if (program === 'rg') {
    const files = tokens.indexOf('--files')
    const stop = tokens.indexOf('--')
    if (files === 1 || (listFiles && files > 1 && (stop < 0 || files < stop)))
      return { action: 'run_command', hint: 'rg_files' }
  }
  if ((program === 'rg' || program === 'grep') && verb && !tokens.includes('--files')) {
    if (tokens.slice(1).some((s) => !s.startsWith('-') && s.length))
      return { action: 'search', hint: program === 'rg' ? 'rg_search' : 'grep_search' }
    return
  }
  if (
    program === 'pytest' ||
    ((program === 'python3' || program === 'python') && verb === '-m' && args[0] === 'pytest')
  )
    return { action: 'run_test', hint: 'pytest' }
  if (program === 'make' && args.length) return
  let index = 1
  if (program === 'pnpm') {
    if (verb === '--filter' || verb === '-F') index += 2
    else if (verb?.startsWith('--filter=') && verb.length > 9) index++
  }
  if (program === 'pnpm' || program === 'npx') {
    const runner = program === 'pnpm' && tokens[index] === 'exec' ? index + 1 : index
    if (tokens[runner] === 'vitest' && tokens[runner + 1] === 'run')
      return { action: 'run_test', hint: 'vitest_run' }
  }
  if (program === 'npm' && verb === 'build') return
  if ((program === 'pnpm' || program === 'npm') && tokens[index] === 'run') index++
  const key = program + ' ' + tokens[index]
  const test = tests.get(key)
  if (test) return { action: 'run_test', hint: test }
  const command = commands.get(key)
  if (command) return { action: 'run_command', hint: command }
}

export function initialAction(note: Record<string, unknown>, action: ToolAction): Label {
  if (note.sessionUpdate !== 'tool_call') return { action }
  const input = isRecord(note.rawInput) ? note.rawInput : {}
  if (action === 'external') {
    const hint = integration(input.server, input.tool)
    return { action, ...(hint && { hint }) }
  }
  if (action === 'other' && note.kind === 'read' && note.name === 'view_image')
    return { action, hint: 'view_image' }
  if (action === 'search') {
    // 实时首报时动作常是 other。重放省略 type，只有明确的网页动作才可归类。
    const type = isRecord(input.action) ? input.action.type : undefined
    if (
      input.type === 'webSearch' ||
      (input.type === undefined &&
        typeof input.query === 'string' &&
        (type === 'search' || type === 'openPage' || type === 'findInPage'))
    )
      return { action, hint: 'web_search' }
    if (!localSearchInput(input)) return { action }
  } else if (action !== 'run_command' && action !== 'git_status' && action !== 'run_test')
    return { action }
  const tokens = words(input.command)
  const result =
    tokens && classify(tokens, note.kind === 'read' && input.commandAction === 'listFiles')
  if (
    result &&
    (note.kind === 'execute' ||
      (note.kind === 'search' && result.action === 'search') ||
      (note.kind === 'read' && (result.hint === 'ls_files' || result.hint === 'rg_files')))
  )
    return result
  return { action }
}
