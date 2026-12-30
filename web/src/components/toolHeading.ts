import type { ToolDetail, ToolHint, ToolSummary } from '@nerveagents/protocol'
import type { TFunction } from 'i18next'
import { visibleText } from './TimelineText.js'

// 固定名称只代表动作分类，不尝试还原参数。不要用服务器传来的原文做翻译键。
const names = {
  git_log: 'git log',
  git_diff: 'git diff',
  git_show: 'git show',
  git_branch: 'git branch',
  git_add: 'git add',
  git_commit: 'git commit',
  git_fetch: 'git fetch',
  git_checkout: 'git checkout',
  git_switch: 'git switch',
  git_ls_files: 'git ls-files',
  git_rev_parse: 'git rev-parse',
  git_status_short: 'git status',
  go_test: 'go test',
  pnpm_test: 'pnpm test',
  npm_test: 'npm test',
  cargo_test: 'cargo test',
  pytest: 'pytest',
  make_check: 'make check',
  make_test: 'make test',
  make_build: 'make build',
  pnpm_build: 'pnpm build',
  npm_build: 'npm run build',
  pnpm_lint: 'pnpm lint',
  pnpm_typecheck: 'pnpm typecheck',
  go_build: 'go build',
  go_vet: 'go vet',
  go_fmt: 'go fmt',
  vitest_run: 'vitest run',
  rg_files: 'rg --files',
  rg_search: 'rg',
  grep_search: 'grep',
  github_fetch_file: 'github.fetch_file',
  github_search_code: 'github.search_code',
  github_get_issue: 'github.get_issue',
  github_list_issues: 'github.list_issues',
  github_get_pull_request: 'github.get_pull_request',
  github_get_file_contents: 'github.get_file_contents',
  playwright_navigate: 'playwright.browser_navigate',
  playwright_snapshot: 'playwright.browser_snapshot',
  playwright_click: 'playwright.browser_click',
  playwright_screenshot: 'playwright.browser_take_screenshot',
  view_image: null,
  ls_files: null,
  web_search: null,
} satisfies Record<ToolHint, string | null>

export type Heading = {
  primary: string
  secondary?: string
  directory?: string
  mono?: boolean
}

// 仅展开期间从当前已核实的输入块取一行。截断处不拼尾部，输出和报错永远不当输入。
function preview(detail: ToolDetail, action: ToolSummary['action']): Heading | undefined {
  const block = detail.blocks[0]
  if (block?.state !== 'present' || !block.text) return
  if (action === 'external' && block.kind === 'arguments') {
    if (block.text.length > 65536) return
    try {
      const input: unknown = JSON.parse(block.text)
      if (!input || typeof input !== 'object' || !('tool' in input) || !('server' in input)) return
      const { server, tool } = input
      if (
        typeof server !== 'string' ||
        typeof tool !== 'string' ||
        !server ||
        !tool ||
        server.length > 128 ||
        tool.length > 128
      )
        return
      return { primary: visibleText(tool), secondary: visibleText(server), mono: true }
    } catch {
      return
    }
  }
  if (
    block.kind !== 'command' ||
    !['run_command', 'git_status', 'run_test', 'search'].includes(action)
  )
    return
  const end = /[\ud800-\udbff]/.test(block.text[319] ?? '') ? 319 : 320
  const line = block.text.slice(0, end).split(/[\r\n]/, 1)[0]!
  if (!line.trim()) return
  const clipped = line.length < block.text.length || detail.blocks[1]?.kind === 'command'
  const text = visibleText(line.trim()) + (clipped ? '…' : '')
  const stop = text.indexOf(' ')
  return stop < 0
    ? { primary: text, mono: true }
    : { primary: text.slice(0, stop), secondary: text.slice(stop + 1), mono: true }
}

export function toolHeading(t: TFunction, summary: ToolSummary, detail?: ToolDetail): Heading {
  const { action, hint, path, fileCount } = summary
  const title = t(`timeline.tools.action.${action}`)
  if (action === 'read_file' || action === 'change_file') {
    if (path) {
      const split = path.lastIndexOf('/') + 1
      return {
        directory: visibleText(path.slice(0, split)),
        primary: visibleText(path.slice(split)),
        mono: true,
      }
    }
    if (fileCount !== undefined)
      return { primary: title, secondary: t('timeline.tools.fileCount', { n: fileCount }) }
  }
  if (hint === 'ls_files' || hint === 'web_search' || hint === 'view_image')
    return { primary: t(`timeline.tools.hint.${hint}`) }
  if (hint && Object.hasOwn(names, hint)) {
    const primary = names[hint]
    if (hint === 'git_status_short')
      return { primary, secondary: t('timeline.tools.hint.short'), mono: true }
    if (hint === 'rg_search' || hint === 'grep_search')
      return { primary, secondary: t('timeline.tools.hint.search'), mono: true }
    return { primary, mono: true }
  }
  if (action === 'git_status') return { primary: 'git status', mono: true }
  return (detail && preview(detail, action)) ?? { primary: title }
}
