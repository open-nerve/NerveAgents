import type { ToolHint, ToolSummary } from '@nerveagents/protocol'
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
  prefix?: string
  mono?: boolean
}

// 行头只认概览。展开、刷新或关闭详情都不能替换它。
export function toolHeading(t: TFunction, summary: ToolSummary): Heading {
  const { action, hint, path, fileCount, preview } = summary
  const title = t(`timeline.tools.action.${action}`)
  if (action === 'read_file' || action === 'change_file') {
    if (path) {
      const split = path.lastIndexOf('/') + 1
      return {
        prefix: visibleText(path.slice(0, split)),
        primary: visibleText(path.slice(split)),
        mono: true,
      }
    }
    if (fileCount !== undefined)
      return { primary: title, secondary: t('timeline.tools.fileCount', { n: fileCount }) }
  }
  const known = hint && Object.hasOwn(names, hint) ? names[hint] : undefined
  if (hint !== 'web_search' && typeof preview === 'string' && preview) {
    const text = visibleText(preview)
    // 机器回传“服务名: 工具名”，窄屏优先留出工具名的位置。
    if (action === 'external') {
      const split = text.indexOf(': ')
      if (split > 0 && split + 2 < text.length)
        return { prefix: text.slice(0, split + 2), primary: text.slice(split + 2), mono: true }
    }
    // 只给已有前缀加重，不重新拼写命令、拆壳或改写空格。
    const prefix = known ?? (action === 'git_status' ? 'git status' : undefined)
    const end = prefix && text.startsWith(prefix + ' ') ? prefix.length : text.indexOf(' ')
    if (end <= 0 || end === text.length - 1 || text === prefix) return { primary: text, mono: true }
    return { primary: text.slice(0, end), secondary: text.slice(end + 1), mono: true }
  }
  if (hint === 'ls_files' || hint === 'web_search' || hint === 'view_image')
    return { primary: t(`timeline.tools.hint.${hint}`) }
  if (known) {
    const primary = known
    if (hint === 'git_status_short')
      return { primary, secondary: t('timeline.tools.hint.short'), mono: true }
    if (hint === 'rg_search' || hint === 'grep_search')
      return { primary, secondary: t('timeline.tools.hint.search'), mono: true }
    return { primary, mono: true }
  }
  if (action === 'git_status') return { primary: 'git status', mono: true }
  return { primary: title }
}
