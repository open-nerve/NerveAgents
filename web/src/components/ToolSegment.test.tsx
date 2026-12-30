import { fireEvent, render, screen } from '@testing-library/react'
import type {
  ApprovalRow,
  SegmentRow,
  ToolRow,
  ToolStatus,
  ToolDetail,
} from '@nerveagents/protocol'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n/index.js'
import { SegmentHeading, ToolLine } from './ToolSegment.js'
import type { Pane } from '../session/useToolDetail.js'

const at = '2026-12-01T12:00:00.000Z'
const base = { turnId: 't', at, recordId: '10', revision: '8' }
const segment: SegmentRow = {
  ...base,
  kind: 'segment',
  body: {
    lastRecordId: '17',
    closedBy: '18',
    calls: 6,
    approvals: 2,
    succeeded: 5,
    failed: 1,
    approved: 2,
    queued: 0,
    running: 0,
    cancelled: 0,
    unknown: 0,
    pending: 0,
    refused: 0,
    answered: 0,
    expired: 0,
  },
}
function tool(status: ToolStatus): ToolRow {
  return {
    ...base,
    kind: 'tool_call',
    segmentId: '10',
    body: {
      callKey: 'call',
      summary: {
        action: 'read_file',
        status,
        runtime: 'input',
        history: 'input_output',
        path: 'source/目录/compile.ts',
      },
      availability: 'available',
      approvals: [],
    },
  }
}

it('uses whole-segment totals, labels exceptions and reports the toggle state', async () => {
  const i18n = await createI18n('zh')
  const toggle = vi.fn()
  const tree = (row: SegmentRow, expanded: boolean) => (
    <I18nextProvider i18n={i18n}>
      <SegmentHeading row={row} expanded={expanded} toggle={toggle} online />
    </I18nextProvider>
  )
  const { rerender } = render(tree(segment, false))
  const button = screen.getByRole('button', { name: '6 次工具调用 · 2 次审批 · 1 次失败' })
  expect(button).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(button)
  expect(toggle).toHaveBeenCalledOnce()
  rerender(
    tree(
      {
        ...segment,
        body: {
          ...segment.body,
          calls: 287,
          approvals: 3,
          running: 1,
          cancelled: 1,
          unknown: 1,
          pending: 2,
          refused: 1,
        },
      },
      true,
    ),
  )
  expect(button).toHaveAttribute('aria-expanded', 'true')
  for (const part of [
    '287 次工具调用',
    '3 次审批',
    '1 项运行中',
    '1 次取消',
    '1 项结果未知',
    '2 项待审批',
    '1 次拒绝',
  ])
    expect(button).toHaveTextContent(part)
})

it('labels each state without relying on color and never renders a raw activity title', async () => {
  const i18n = await createI18n('zh')
  const tree = (status: ToolStatus, online = true) => (
    <I18nextProvider i18n={i18n}>
      <ToolLine row={tool(status)} online={online} jump={vi.fn()} />
    </I18nextProvider>
  )
  const { rerender } = render(tree('running'))
  for (const [status, text] of [
    ['running', '运行中'],
    ['failed', '失败'],
    ['pending', '等待执行'],
    ['succeeded', '成功'],
    ['unknown', '结果未知'],
    ['cancelled', '已取消'],
  ] as const) {
    rerender(tree(status))
    const trigger = screen.getByRole('button')
    expect(trigger).toHaveAccessibleName(new RegExp('读取.*source/目录/compile.ts.*' + text))
    expect(trigger).toHaveTextContent('compile.ts')
    if (status === 'succeeded' || status === 'running') {
      expect(trigger).not.toHaveTextContent(text)
      expect(trigger.querySelector('.na-tool-dot.' + status)).not.toBeNull()
    } else expect(trigger).toHaveTextContent(text)
  }
  rerender(tree('running', false))
  expect(screen.getByRole('button')).toHaveAccessibleName(/运行中 · 待同步/)
  expect(screen.getByText('待同步')).toBeVisible()
  expect(screen.queryByText('运行中')).toBeNull()
})

it('links only explicit locations and discloses a partial list', async () => {
  const row = tool('succeeded')
  row.body.approvalCount = 20000
  const second = { recordId: '109', segmentId: '10', approvalId: 'second' }
  row.body.approvals = [{ recordId: '13', segmentId: '10', approvalId: 'first' }, second]
  const jump = vi.fn()
  render(
    <I18nextProvider i18n={await createI18n('en')}>
      <ToolLine row={row} online jump={jump} />
    </I18nextProvider>,
  )
  expect(screen.getByText(/20000 approvals/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Approval 2' }))
  expect(jump).toHaveBeenCalledWith(second)
})

import { Timeline } from './Timeline.js'
import { expectLabels } from '../session/history-cases.js'

it('folds once on a saved conclusion, preserving manual expansion, notifications and complete-turn labels', async () => {
  const i18n = await createI18n('zh')
  const open = { ...segment.body }
  delete open.closedBy
  const loadMembers = vi.fn()
  const window = {
    loading: false,
    revision: '8',
    records: [tool('succeeded'), { ...tool('failed'), recordId: '12' }],
    hasBefore: false,
    hasAfter: true,
    error: undefined,
  }
  const tree = (closed: boolean, revision = '8') => (
    <I18nextProvider i18n={i18n}>
      <Timeline
        history={{
          loading: false,
          members: new Map([['10', window]]),
          pending: [],
          pendingPreview: new Map(),
          cards: new Map(),
          subscribed: true,
          confirmed: revision,
          generation: 1,
          epoch: 'one',
          gapBefore: undefined,
          loadMembers,
          loadOlder: vi.fn(),
          locate: vi.fn(),
        }}
        records={[
          { ...segment, revision, body: closed ? segment.body : open },
          {
            ...base,
            kind: 'notice',
            recordId: '11',
            body: { code: 'agent_command_not_allowed', message: 'blocked' },
          },
          ...(closed
            ? [
                {
                  ...base,
                  kind: 'agent_message' as const,
                  messageId: 'm',
                  recordId: '305',
                  body: { text: '保存了' },
                },
              ]
            : []),
        ]}
        turns={
          new Map([
            [
              't',
              {
                kind: 'turn',
                turnId: 't',
                revision,
                body: { coverage: 'complete', finalRecordId: '305' },
              },
            ],
          ])
        }
        messages={closed ? [] : [{ turnId: 't', messageId: 'm', text: '正在输出' }]}
        waiting={new Set()}
        onAnswer={vi.fn()}
        disabled={false}
      />
    </I18nextProvider>
  )
  const { rerender, container } = render(tree(false))
  const ids = () =>
    [...container.querySelectorAll<HTMLElement>('[data-record-id]')].map(
      (el) => el.dataset.recordId,
    )
  expect(ids()).toEqual(['10', '11', '12'])
  expect(screen.getByText('正在输出')).toBeVisible()
  rerender(tree(true))
  expect(ids()).toEqual(['11', '305'])
  fireEvent.click(screen.getByRole('button', { name: '6 次工具调用 · 2 次审批 · 1 次失败' }))
  expect(ids()).toEqual(['10', '11', '12', '305'])
  rerender(tree(true, '9'))
  expect(ids()).toEqual(['10', '11', '12', '305'])
  expectLabels({
    final: [...container.querySelectorAll('.na-final')].map(
      (el) => el.closest('li')!.dataset.recordId!,
    ),
    rejected: [...container.querySelectorAll('.na-end.rejected')].map(
      (el) => el.closest('li')!.dataset.recordId!,
    ),
  })
  fireEvent.click(screen.getByRole('button', { name: '加载后续调用' }))
  expect(loadMembers).toHaveBeenCalledWith('10', 'after')
})

it('只读待办可以在收起段外定位，核对完成前按钮不可用，已知终态优先', async () => {
  const i18n = await createI18n('zh')
  const locate = vi.fn()
  const card: ApprovalRow = {
    ...base,
    recordId: '13',
    segmentId: '10',
    kind: 'approval',
    body: {
      approvalId: 'card',
      title: '检查操作',
      toolKind: 'run',
      detail: {},
      options: [{ kind: 'allow_once', label: '', optionId: 'yes' }],
      state: { status: 'pending' },
    },
  }
  const ended: ApprovalRow = {
    ...card,
    revision: '9',
    body: { ...card.body, state: { status: 'expired' } },
  }
  const tree = (known?: ApprovalRow) => (
    <I18nextProvider i18n={i18n}>
      <Timeline
        history={{
          loading: false,
          members: new Map(),
          pending: [],
          pendingPreview: new Map([['card', card]]),
          cards: known ? new Map([['card', known]]) : new Map(),
          subscribed: true,
          confirmed: '9',
          generation: 1,
          epoch: 'one',
          gapBefore: undefined,
          loadMembers: vi.fn(),
          loadOlder: vi.fn(),
          locate,
        }}
        records={[segment]}
        turns={new Map()}
        messages={[]}
        waiting={new Set()}
        onAnswer={vi.fn()}
        disabled={false}
      />
    </I18nextProvider>
  )
  const { rerender } = render(tree())
  expect(screen.getByText('正在核对审批状态…')).toBeVisible()
  expect(screen.getByRole('button', { name: /允许一次/ })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: '定位原记录' }))
  expect(locate).toHaveBeenCalledWith('13', '10')
  rerender(tree({ ...card, revision: '7', answerCommandId: 'busy' }))
  expect(screen.getByText('正在等待机器确认…')).toBeVisible()
  expect(screen.getByRole('button', { name: /允许一次/ })).toBeDisabled()
  rerender(tree(ended))
  expect(screen.queryByText('正在核对审批状态…')).toBeNull()
  expect(screen.queryByRole('button', { name: /允许一次/ })).toBeNull()
})

it('十种动作都有图标和可读名称，没有首行时使用固定提示或通用动作', async () => {
  const i18n = await createI18n('zh')
  const sample = tool('succeeded')
  const tree = (summary: ToolRow['body']['summary']) => (
    <I18nextProvider i18n={i18n}>
      <ToolLine row={{ ...sample, body: { ...sample.body, summary } }} online jump={vi.fn()} />
    </I18nextProvider>
  )
  const { rerender } = render(tree(sample.body.summary))
  for (const [action, title, hint] of [
    ['run_command', 'git log', 'git_log'],
    ['run_command', '执行命令'],
    ['run_test', 'go test', 'go_test'],
    ['run_test', '执行测试'],
    ['git_status', 'git status'],
    ['search', '访问网页', 'web_search'],
    ['search', '搜索'],
    ['external', 'github.fetch_file', 'github_fetch_file'],
    ['external', '调用外部工具'],
    ['delegate', '委派任务'],
    ['wait', '等待'],
    ['change_file', '修改'],
    ['read_file', '读取'],
    ['other', '查看图片', 'view_image'],
    ['other', '使用工具'],
  ] as const) {
    rerender(
      tree({
        action,
        status: 'succeeded',
        history: 'unknown',
        runtime: 'unknown',
        ...(hint && { hint }),
      }),
    )
    const button = screen.getByRole('button')
    expect(button).toHaveTextContent(title)
    expect(button.querySelectorAll('svg')).toHaveLength(1)
    expect(button.querySelector('button')).toBeNull()
    expect(button).not.toHaveTextContent(/查看详情|暂时无法|成功/)
    expect(button).toHaveAccessibleName(/成功/)
    if (action === 'search') {
      expect(button.querySelector('strong')?.textContent).toBe(title)
      expect(button.title).not.toContain('搜索代码')
      if (!hint) expect(button.title).not.toContain('网页')
      else {
        expect(button).toHaveAccessibleName(/^访问网页 · 成功/)
        expect(button.querySelector('.lucide-globe')).not.toBeNull()
      }
    }
    if (!hint && action === 'run_command')
      expect(button.querySelector('time')).toHaveAttribute('datetime', at)
  }
  rerender(
    tree({
      action: 'change_file',
      status: 'failed',
      history: 'unknown',
      runtime: 'unknown',
      fileCount: 8,
    }),
  )
  expect(screen.getByRole('button')).toHaveTextContent(/修改.*8 个文件.*失败/)
  rerender(tree({ ...sample.body.summary, path: 'src/x\u200By/组件.ts' }))
  const path = screen.getByRole('button')
  expect(path).toHaveAccessibleName(/src\/x⟦U\+200B⟧y\/组件.ts/)
  expect(path.querySelector('strong')).toHaveTextContent('组件.ts')
  // 已知网页搜索不能带命令预览，即使收到了不一致的记录，也不展示原文。
  rerender(
    tree({
      action: 'search',
      hint: 'web_search',
      preview: 'unexpected command',
      status: 'succeeded',
      history: 'unknown',
      runtime: 'unknown',
    }),
  )
  const web = screen.getByRole('button')
  expect(web).toHaveTextContent('访问网页')
  expect(web).toHaveAccessibleName(/^访问网页 · 成功/)
  expect(web.title).not.toContain('unexpected command')
})

const detail: ToolDetail = {
  source: 'history',
  capturedAt: at,
  nativeCoverage: 'complete',
  truncated: false,
  blocks: [
    { kind: 'command', state: 'present', text: 'detail-only command' },
    { kind: 'output', state: 'present', text: 'detail-only output' },
  ],
}

it('首行优先于固定提示，保留空格、参数和截断标记，英文、悬停及读屏都能辨认', async () => {
  const i18n = await createI18n('en')
  const sample = tool('succeeded')
  const tree = (summary: ToolRow['body']['summary']) => (
    <I18nextProvider i18n={i18n}>
      <ToolLine row={{ ...sample, body: { ...sample.body, summary } }} online jump={vi.fn()} />
    </I18nextProvider>
  )
  const { rerender } = render(tree(sample.body.summary))
  rerender(
    tree({
      action: 'search',
      hint: 'web_search',
      status: 'succeeded',
      history: 'unknown',
      runtime: 'unknown',
    }),
  )
  const web = screen.getByRole('button')
  expect(web.textContent).toBe('Web activity')
  expect(web.title).toMatch(/^Web activity · /)
  for (const [action, preview, primary, hint] of [
    ['run_command', 'git log -5 --oneline -- src/组件.ts', 'git log', 'git_log'],
    ['run_command', "printf '%s' 'word  two'", 'printf'],
    ['run_test', 'go test -race ./...', 'go test', 'go_test'],
    ['git_status', 'git status --short --branch', 'git status', 'git_status_short'],
    ['search', 'rg -n "name" src', 'rg', 'rg_search'],
    ['search', 'grep -n "api_key" src/example.env', 'grep', 'grep_search'],
    ['search', 'rg -e "<a>" -e "https://example.invalid/?p=1&k=2" src', 'rg', 'rg_search'],
    ['run_command', "ls -la 'docs/测试  文档'", 'ls', 'ls_files'],
    ['run_command', 'rg --files --hidden src', 'rg --files', 'rg_files'],
    ['search', 'Search symbol', 'Search'],
    ['external', 'codex_apps: github.fetch_file', 'github.fetch_file', 'github_fetch_file'],
    ['external', 'tools: lookup', 'lookup'],
    ['run_command', 'ls ', 'ls '],
    ['run_command', 'x'.repeat(318) + '📌…', 'x'.repeat(318) + '📌…'],
  ] as const) {
    rerender(
      tree({
        action,
        preview,
        status: 'succeeded',
        history: 'unknown',
        runtime: 'unknown',
        ...(hint && { hint }),
      }),
    )
    const button = screen.getByRole('button')
    expect(button.textContent).toBe(preview)
    expect(button.querySelector('a,img')).toBeNull()
    if (hint === 'ls_files' || hint === 'rg_files')
      expect(button.querySelector('.lucide-folder-open')).not.toBeNull()
    expect(button.querySelector('strong')?.textContent).toBe(primary)
    expect(button.querySelector('time')).toBeNull()
    expect(button.title).toContain(preview)
    expect(button.title).toContain('Succeeded')
    expect(button.getAttribute('aria-label')).toBe(button.title)
  }
  rerender(
    tree({
      action: 'run_command',
      preview: 'printf <img>\u202e\u200b',
      status: 'failed',
      history: 'unknown',
      runtime: 'unknown',
    }),
  )
  const button = screen.getByRole('button')
  expect(button).toHaveTextContent('printf <img>⟦U+202E⟧⟦U+200B⟧')
  expect(button).toHaveAccessibleName(/printf <img>⟦U\+202E⟧⟦U\+200B⟧.*Failed/)
  expect(button.querySelector('img')).toBeNull()
})

it('展开、刷新、读取失败和收起都不从详情提取或替换工具行首行', async () => {
  const i18n = await createI18n('zh')
  const sample = tool('succeeded')
  const args = {
    kind: 'arguments',
    state: 'present',
    text: '{"server":"demo","tool":"detail-only","arguments":{}}',
  } as const
  const tree = (summary: ToolRow['body']['summary'], pane?: Pane) => (
    <I18nextProvider i18n={i18n}>
      <ToolLine
        row={{ ...sample, body: { ...sample.body, summary } }}
        online
        jump={vi.fn()}
        pane={pane}
      />
    </I18nextProvider>
  )
  const { rerender } = render(tree(sample.body.summary))
  const button = screen.getByRole('button')
  for (const [action, preview, block] of [
    ['run_command', "sh -c 'ls -a; head README* | head -120'", detail.blocks[0]!],
    ['run_command', undefined, detail.blocks[0]!],
    ['external', 'tools.lookup', args],
    ['external', undefined, args],
  ] as const) {
    const summary: ToolRow['body']['summary'] = {
      action,
      status: 'succeeded',
      history: 'input_output',
      runtime: 'unknown',
      ...(preview && { preview }),
    }
    rerender(tree(summary))
    const title = button.textContent
    if (preview) expect(title).toBe(preview)
    else expect(button.querySelector('time')).toHaveAttribute('datetime', at)
    for (const pane of [
      { loading: true },
      { detail: { ...detail, blocks: [block, detail.blocks[1]!] } },
      { loading: true },
      { reason: 'unavailable' },
      undefined,
    ] satisfies (Pane | undefined)[]) {
      rerender(tree(summary, pane))
      expect(button.textContent).toBe(title)
      expect(button.title).not.toContain('detail-only')
      expect(button.getAttribute('aria-label')).not.toContain('detail-only')
    }
  }
})
