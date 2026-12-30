import { fireEvent, render, screen, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import type {
  HistoryRecord,
  TurnOutcome,
  AgentMessageTimelineRecord,
  ApprovalTimelineRecord,
  TurnEndTimelineRecord,
  TimelineRecord,
} from '@nerveagents/protocol'
import { createI18n } from '../i18n/index.js'
import { Timeline } from './Timeline.js'

const row = { turnId: 't', at: '2026-12-01T12:00:00.000Z' }
function agent(id: number, text: string): AgentMessageTimelineRecord {
  return { ...row, kind: 'agent_message', id, messageId: 'm' + id, body: { text } }
}
function end(id: number, reason: TurnEndTimelineRecord['body']['reason']): TurnEndTimelineRecord {
  return {
    ...row,
    id,
    kind: 'turn_end',
    body: {
      reason,
      durationMs: 192123,
      usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
    },
  }
}
function decision(
  id: number,
  choice: 'reject_once' | 'reject_always' | 'allow_once',
): ApprovalTimelineRecord {
  return {
    ...row,
    id,
    kind: 'approval',
    body: {
      approvalId: 'a' + id,
      title: 'Write',
      toolKind: 'edit',
      detail: { command: 'check' },
      options: [{ kind: choice, optionId: 'decide', label: 'Choose' }],
      state: { status: 'answered', optionId: 'decide' },
    },
  }
}
async function show(
  records: TimelineRecord[],
  lang: 'zh' | 'en' = 'zh',
  outcome: TurnOutcome = { coverage: 'complete' },
  currentTurn: string | null = null,
) {
  const i18n = await createI18n(lang)
  const tree = (
    rows: TimelineRecord[],
    messages: { turnId: string; messageId: string; text: string }[] = [],
  ) => (
    <I18nextProvider i18n={i18n}>
      <Timeline
        currentTurn={currentTurn}
        records={rows.map(
          (row) => ({ ...row, recordId: String(row.id), revision: '1' }) satisfies HistoryRecord,
        )}
        turns={new Map([['t', { kind: 'turn', turnId: 't', revision: '1', body: outcome }]])}
        messages={messages}
        disabled={false}
        waiting={new Set()}
        onAnswer={vi.fn()}
      />
    </I18nextProvider>
  )
  const { container, rerender } = render(tree(records))
  const byId = (id: number) =>
    within(container.querySelector<HTMLElement>('[data-record-id="' + id + '"]')!)
  return { container, byId, tree, rerender }
}

it('marks only the last agent message of a completed turn as final, retaining stable record anchors', async () => {
  const { container, byId } = await show(
    [
      { ...row, id: 1, kind: 'user_message', body: { text: '**Hello**' } },
      agent(2, 'A first idea'),
      agent(3, '**The result**'),
      decision(4, 'allow_once'),
      end(5, 'completed'),
      { ...agent(6, 'Still working'), turnId: 'another' },
    ],
    'zh',
    { coverage: 'complete', finalRecordId: '3' },
  )
  expect(
    [...container.querySelectorAll('[data-record-id]')].map((n) =>
      n.getAttribute('data-record-id'),
    ),
  ).toEqual(['1', '2', '3', '4', '5', '6'])
  expect(byId(1).getByText('**Hello**')).toBeVisible()
  expect(byId(2).getByText('过程')).toBeVisible()
  expect(byId(3).getByText('最终结论')).toBeVisible()
  expect(byId(3).getByText('The result').tagName).toBe('STRONG')
  expect(byId(5).getByText('回合完成')).toBeVisible()
  expect(byId(5).getByText(/3 分 12 秒/)).toBeVisible()
  expect(byId(5).queryByText(/token/i)).toBeNull()
  expect(byId(6).getByText('过程')).toBeVisible()
})

it('switches between the empty view, partial text, and completed content', async () => {
  const { tree, rerender } = await show([])
  expect(screen.getByText('还没有消息')).toBeVisible()
  rerender(tree([], [{ turnId: row.turnId, messageId: 'm1', text: 'Taking a look' }]))
  expect(screen.getByText('Taking a look')).toBeVisible()
  expect(screen.queryByText('还没有消息')).toBeNull()
  rerender(tree([agent(1, 'Taking a look now')]))
  expect(screen.queryByText('Taking a look')).toBeNull()
  expect(screen.getByText('Taking a look now')).toBeVisible()
})

it.each(['reject_once', 'reject_always'] as const)(
  'uses the last answered refusal (%s) only when that same turn ended in cancellation',
  async (kind) => {
    const { byId } = await show(
      [
        decision(1, 'allow_once'),
        decision(2, kind),
        end(3, 'cancelled'),
        { ...end(4, 'cancelled'), turnId: 'other' },
        { ...decision(5, kind), turnId: 'later' },
        { ...decision(6, 'allow_once'), turnId: 'later' },
        { ...end(7, 'cancelled'), turnId: 'later' },
        { ...decision(8, kind), turnId: 'failed' },
        { ...end(9, 'failed'), turnId: 'failed' },
      ],
      'zh',
      { coverage: 'complete', rejectedApprovalId: 'a2' },
    )
    expect(byId(3).getByText('已拒绝，agent 停下了')).toBeVisible()
    expect(byId(3).queryByText('已取消')).toBeNull()
    expect(byId(4).getByText('已取消')).toBeVisible()
    expect(byId(7).getByText('已取消')).toBeVisible()
    expect(byId(9).getByText('回合失败')).toBeVisible()
  },
)

it('keeps interrupted text separate from a conclusion and explains the error code', async () => {
  const { byId } = await show([
    agent(1, 'in progress'),
    {
      ...row,
      id: 2,
      kind: 'notice',
      body: { code: 'agent_command_not_allowed', message: 'blocked' },
    },
    end(3, 'interrupted'),
  ])
  expect(byId(1).queryByText('最终结论')).toBeNull()
  expect(byId(2).getByText(/查看或更改机器上登录的 Codex 账号/)).toBeVisible()
  expect(byId(2).getByText(/没有把消息交给 Codex/)).toBeVisible()
  expect(byId(2).getByText(/去掉消息开头的账号命令/)).toBeVisible()
  expect(byId(3).getByText('回合中断')).toBeVisible()
  expect(byId(3).getByText(/末尾的内容可能不完整/)).toBeVisible()
  expect(byId(2).queryByText('raw')).toBeNull()
})

it('does not inject markup, remote images or executable links from messages', async () => {
  const { container } = await show(
    [
      agent(
        1,
        '<script>run()</script>\n\n<b>text</b>\n\n![remote](https://example.test/beacon)\n\n[external](https://example.test/guide)',
      ),
      agent(
        2,
        '[bad](javascript:run) [embedded](data:text/html,run) [file](file:///temp) [relative](/api/me) [implicit](//example.test/s)',
      ),
      { ...row, id: 3, kind: 'user_message', body: { text: '<iframe></iframe>' } },
      agent(4, '[deceptive](https://example.test/right\u202Ewrong)'),
    ],
    'en',
  )
  expect(container.querySelector('script,b,img,iframe')).toBeNull()
  expect(container.textContent).toContain('<script>run()</script>')
  expect(container.textContent).toContain('<b>text</b>')
  expect(container.textContent).toContain('remote')
  const link = screen.getByRole('link', { name: 'external' })
  expect(link).toHaveAttribute('href', 'https://example.test/guide')
  expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  expect(screen.getAllByRole('link')).toHaveLength(1)
})

const issues = [
  '| 问题 | 影响 |',
  '|---|---|',
  '| **网络中断** | 消息会暂存 |',
  '| 使用旧备份 | 核对 `A\\|B` |',
].join('\n')

it('renders Markdown tables between paragraphs of an agent response, with headers and inline text', async () => {
  const { byId } = await show([
    agent(1, '已知限制\n\n' + issues + '\n\n后续安排\n\n项目 | 数量\n:--- | ---:\n待办 | 2'),
    end(2, 'completed'),
  ])
  const response = byId(1)
  expect(response.getByText('已知限制')).toBeVisible()
  expect(response.getByText('后续安排')).toBeVisible()
  const tables = response.getAllByRole('table')
  expect(tables).toHaveLength(2)
  const first = within(tables[0]!)
  expect(first.getAllByRole('row')).toHaveLength(3)
  expect(first.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
    '问题',
    '影响',
  ])
  expect(first.getAllByRole('cell')).toHaveLength(4)
  expect(first.getByText('网络中断').tagName).toBe('STRONG')
  expect(first.getByText('A|B').tagName).toBe('CODE')
  expect(within(tables[1]!).getByRole('cell', { name: '2' })).toHaveStyle({ textAlign: 'right' })
})

it('keeps live text, user messages and code literal while formatting a saved table', async () => {
  const rows: TimelineRecord[] = [
    { ...row, id: 1, kind: 'user_message', body: { text: issues } },
    agent(2, '```md\n' + issues + '\n```\n\n未成表 | 仍是段落'),
  ]
  const { tree, rerender, byId } = await show(rows)
  rerender(tree(rows, [{ turnId: row.turnId, messageId: 'm3', text: issues }]))
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.getByText('实时文字').closest('article')?.textContent).toContain(issues)
  rerender(tree([...rows, agent(3, issues)]))
  expect(byId(1).getByRole('article').textContent).toContain(issues)
  expect(byId(2).getByRole('article').querySelector('pre')?.textContent).toContain(issues)
  expect(byId(2).getByText('未成表 | 仍是段落')).toBeVisible()
  expect(screen.queryByText('实时文字')).toBeNull()
  expect(screen.getAllByRole('table')).toHaveLength(1)
  expect(byId(3).getByRole('cell', { name: '消息会暂存' })).toBeVisible()
})

it('applies the same link, HTML and image restrictions inside table cells', async () => {
  const { container } = await show([
    agent(
      1,
      [
        '来源 | 内容',
        '---|---',
        '[指南](https://example.test/guide) | ![缩略图](https://example.test/img)',
        '[相对地址](/api/me) | <b>原文</b>',
        '[无效](javascript:run) | https://example.test/text',
      ].join('\n'),
    ),
  ])
  const table = within(screen.getByRole('table'))
  expect(table.getAllByRole('link')).toHaveLength(1)
  expect(table.getByRole('link', { name: '指南' })).toHaveAttribute('rel', 'noopener noreferrer')
  expect(table.getByText(/未加载图片/)).toBeVisible()
  expect(table.getByText('<b>原文</b>')).toBeVisible()
  expect(container.querySelector('b,img')).toBeNull()
})

it('preserves escaped pipes and fills only missing cells, including when nested in a quote', async () => {
  await show([agent(1, '> 标签 | 含义\n> ---|---\n> 甲\\|乙 | 任一\n> 待补 |')])
  const table = screen.getByRole('table')
  expect(table.closest('blockquote')).not.toBeNull()
  expect(
    within(table)
      .getAllByRole('cell')
      .map((cell) => cell.textContent),
  ).toEqual(['甲|乙', '任一', '待补', ''])
})

it('preserves the last character of a raw table after a byte order mark', async () => {
  const raw = '甲|乙\n---|---\n一|二|末'
  const { container } = await show([agent(1, '\uFEFF前言\n\n' + raw)])
  expect(container.querySelector('pre')?.textContent?.trim()).toBe(raw)
})

it('keeps extra cells visible and limits padding of sparse tables without losing nearby Markdown', async () => {
  const uneven = '列一 | 列二\n---|---\n甲 | 乙 | 最后一项'
  const sparse = '|列'.repeat(50) + '|\n' + '|-'.repeat(50) + '|\n' + '| 值 |\n'.repeat(60)
  const { container } = await show([
    agent(1, uneven + '\n\n' + sparse + '\n' + issues + '\n\n**结束**'),
  ])
  expect(container.textContent).toContain(uneven)
  expect(container.textContent).toContain(sparse.trim())
  expect(screen.getAllByRole('cell')).toHaveLength(4)
  expect(screen.getByText('结束').tagName).toBe('STRONG')
})

it('distinguishes deliberate line breaks, task items and crossed-out advice from plain text', async () => {
  const text = [
    '第一行',
    '第二行  ',
    '第三行',
    '',
    '- [x] 已完成',
    '- [ ] 继续验证',
    '  - 保留子列表',
    '',
    '~~废弃做法~~ 单个 ~保留~',
    '',
    '```text',
    '- [x] 这只是示例',
    '~~不处理~~',
    '```',
  ].join('\r\n')
  const { container } = await show([agent(1, text)])
  expect(container.querySelectorAll('.na-markdown p:first-child br')).toHaveLength(2)
  expect(container.querySelector('del')).toHaveTextContent('废弃做法')
  expect(container.textContent).toContain('单个 ~保留~')
  const tasks = screen.getAllByRole('checkbox')
  expect(tasks).toHaveLength(2)
  expect(tasks[0]).toBeChecked()
  expect(tasks[1]).not.toBeChecked()
  for (const task of tasks) expect(task).toBeDisabled()
  expect(container.querySelector('li ul ul')).toHaveTextContent('保留子列表')
  expect(container.querySelector('pre code')?.textContent).toContain(
    '- [x] 这只是示例\r\n~~不处理~~',
  )
})

it('copies exactly the code or the original Markdown and allows inspecting hidden source', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const code = '  const n = 1\n\n  echo "<test>"  '
  const original = '### 演示\n\n[文件](src/test.ts:22)\n\n```sh\n' + code + '\n```'
  const { container } = await show([agent(1, original)])
  expect(screen.getByText('sh')).toBeVisible()
  const wrap = screen.getByRole('button', { name: '代码自动换行' })
  expect(wrap).toHaveAttribute('aria-pressed', 'false')
  fireEvent.click(wrap)
  expect(container.querySelector('pre')).toHaveClass('na-wrap-code')
  expect(wrap).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByRole('link')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '复制代码' }))
  expect(writeText).toHaveBeenLastCalledWith(code)
  expect(await screen.findByText('已复制')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '查看原文' }))
  expect(container.querySelector('pre')).toBeNull()
  expect(container.querySelector('.na-text')?.textContent).toBe(original)
  fireEvent.click(screen.getByRole('button', { name: '复制原文' }))
  expect(writeText).toHaveBeenLastCalledWith(original)
  fireEvent.click(screen.getByRole('button', { name: '查看排版' }))
  expect(screen.getByRole('heading', { name: '演示' })).toBeVisible()
})

it('provides a manual alternative on copy failure and copies the entire unexpanded message', async () => {
  const writeText = vi.fn(async () => {
    throw new Error('private failure detail')
  })
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const full = 'a'.repeat(13000) + 'end of answer'
  const { container } = await show([agent(1, full)], 'en')
  expect(container.textContent).not.toContain('end of answer')
  fireEvent.click(screen.getByRole('button', { name: 'Copy source' }))
  expect(writeText).toHaveBeenCalledWith(full)
  expect(await screen.findByText(/copy manually/i)).toBeVisible()
  const source = screen.getByRole('textbox', { name: 'Copy source' })
  expect(source).toHaveValue(full)
  expect(source).toHaveAttribute('readonly')
  expect(document.body.textContent).not.toContain('private failure detail')
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('keeps the latest live text visible beyond the preview limit and replaces it on save', async () => {
  const { tree, rerender, container } = await show([])
  const text = '开头' + '字'.repeat(7101) + '🚀'.repeat(6400) + '最新文字。'
  rerender(tree([], [{ turnId: 't', messageId: 'm1', text }]))
  const live = container.querySelector('.na-live .na-text > span')!
  expect(live.textContent?.endsWith('最新文字。')).toBe(true)
  expect(live.textContent?.length).toBeLessThanOrEqual(12288)
  expect(/^[\uDC00-\uDFFF]/u.test(live.textContent!)).toBe(false)
  expect(screen.getByText(/仅显示最近/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '展开全文' }))
  expect(live.textContent).toBe(text)
  rerender(tree([agent(1, text), end(2, 'completed')]))
  expect(container.querySelector('.na-live')).toBeNull()
  expect(container.querySelector('.na-text > span')).toBe(live)
  expect(live.textContent).toBe(text)
  fireEvent.click(screen.getByRole('button', { name: '收起全文' }))
  expect(live.textContent?.startsWith('开头')).toBe(true)
  expect(live.textContent?.includes('最新文字')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: '展开全文' }))
  expect(container.querySelector('.na-text > span')?.textContent).toBe(text)
})

it('keeps generated rule lines and large code samples from disabling unrelated formatting', async () => {
  const code = '-'.repeat(72) + '\n' + 'foo-bar-baz\n'.repeat(170)
  const text = '## 结果\n\n```text\n' + code + '```\n\n' + issues
  const { container } = await show([agent(1, text)])
  expect(screen.getByRole('heading', { name: '结果' })).toBeVisible()
  expect(container.querySelector('pre code')?.textContent).toBe(code)
  expect(screen.getByRole('table')).toBeVisible()
})

it.each([
  '[docs]: /guide',
  '> [doc]: /guide',
  '[](src/test.ts:22)',
  '[ ](https://example.test/file)',
])('keeps otherwise invisible replies readable: %s', async (text) => {
  const { container } = await show([agent(1, text)])
  expect(container.textContent).toContain(text)
  expect(container.querySelector('a')).toBeNull()
})

it('shows local date boundaries across days and retains exact timestamps', async () => {
  const firstDay = new Date(2026, 10, 30, 23, 58)
  const nextDay = new Date(2026, 11, 1, 0, 1)
  const { container } = await show(
    [
      { ...agent(1, 'one'), at: firstDay.toISOString() },
      { ...agent(2, 'two'), at: firstDay.toISOString() },
      { ...agent(3, 'three'), at: nextDay.toISOString() },
    ],
    'en',
  )
  expect([...container.querySelectorAll('.na-day')].map((el) => el.textContent)).toEqual([
    firstDay.toLocaleDateString('en'),
    nextDay.toLocaleDateString('en'),
  ])
  expect(screen.getAllByRole('article')[2]?.querySelector('time')).toHaveAttribute(
    'datetime',
    nextDay.toISOString(),
  )
})

it('shows a truncation warning and avoids rendering a whole megabyte on initial paint', async () => {
  const text = '# '.repeat((1 << 19) - 2) + 'tail'
  const { container } = await show([{ ...agent(1, text), body: { text, truncated: true } }])
  expect(screen.getByText('内容过长，已截断')).toBeVisible()
  expect(container.textContent!.length).toBeLessThan(32000)
  const expand = screen.getByRole('button', { name: /展开/ })
  fireEvent.click(expand)
  expect(container.textContent!.includes('tail')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: /收起/ }))
  expect(container.textContent!.includes('tail')).toBe(false)
})

it.each(['> ', '+ ', '1. ', '1) '])(
  'renders deeply nested %s markup safely as text',
  async (marker) => {
    const text = marker.repeat(3000) + 'middle'
    const { container } = await show([agent(1, text)])
    expect(container.textContent!.includes('middle')).toBe(true)
    expect(container.querySelectorAll('blockquote').length).toBeLessThan(100)
  },
)

it('shows the whole HTTP page even if nested approval lists total over ten thousand items', async () => {
  const notes = Array.from({ length: 1000 }, (_, index) => 'Review ' + index)
  const paths = Array.from({ length: 1000 }, (_, index) => 'path-' + index)
  const rows = Array.from({ length: 6 }, (_, i) => {
    const record = decision(i + 1, 'allow_once')
    record.body.detail = { notes, paths }
    return record
  })
  const { container, byId } = await show(rows)
  expect(container.querySelectorAll('[data-record-id]')).toHaveLength(6)
  expect(container.querySelectorAll('*').length).toBeLessThan(800)
  const last = byId(6)
  for (const expand of last.queryAllByRole('button', { name: /展开全文/ })) fireEvent.click(expand)
  expect(last.getByText(/Review 999/)).toBeVisible()
  expect(last.getByText(/path-999/)).toBeVisible()
})

it('does not infer rejection from duplicate option IDs, even after an earlier refusal', async () => {
  const ambiguous = decision(2, 'reject_always')
  ambiguous.body.options.push({ kind: 'allow_once', optionId: 'decide', label: 'Yes' })
  const { byId } = await show([decision(1, 'reject_once'), ambiguous, end(3, 'cancelled')])
  expect(byId(3).getByText('已取消')).toBeVisible()
  expect(byId(3).queryByText(/已拒绝/)).toBeNull()
  expect(byId(2).queryByText(/拒绝|允许/)).toBeNull()
})

it('keeps deeply indented blocks readable on phones without flattening the rest of the reply', async () => {
  const list = '- '.repeat(14) + '检查结果'
  const quote = '> '.repeat(25) + '保留此行'
  const { container } = await show([agent(1, ['**说明**', list, quote, '- 普通条目'].join('\n\n'))])
  expect(screen.getByText('说明').tagName).toBe('STRONG')
  expect(container.textContent).toContain(list)
  expect(container.textContent).toContain(quote)
  expect(screen.getByText('普通条目').tagName).toBe('LI')
})

it('uses the complete turn evidence even when the last message has not been loaded', async () => {
  const { byId } = await show([agent(304, '先到'), end(306, 'completed')], 'zh', {
    coverage: 'complete',
    finalRecordId: '305',
  })
  expect(byId(304).getByText('过程')).toBeVisible()
})

it('shows a missing-record warning only for the covered turn', async () => {
  const { byId } = await show(
    [end(306, 'completed'), { ...end(307, 'completed'), turnId: 'other' }],
    'zh',
    { coverage: 'incomplete' },
  )
  expect(byId(306).getByText('此回合的工具调用记录不完整。')).toBeVisible()
  expect(byId(307).queryByText(/记录不完整/)).toBeNull()
})

it('shows uncertain coverage immediately, then once with the ending even before the session refresh', async () => {
  const { rerender, tree, byId } = await show(
    [agent(1, '继续')],
    'zh',
    { coverage: 'incomplete' },
    't',
  )
  expect(screen.getByRole('status')).toHaveTextContent('此回合的工具调用记录不完整。')
  rerender(tree([agent(1, '继续'), end(2, 'completed')]))
  expect(screen.getAllByText('此回合的工具调用记录不完整。')).toHaveLength(1)
  expect(byId(2).getByText('此回合的工具调用记录不完整。')).toBeVisible()
})
