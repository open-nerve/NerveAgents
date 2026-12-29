import { fireEvent, render, screen, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import type {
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
async function show(records: TimelineRecord[], lang: 'zh' | 'en' = 'zh') {
  const i18n = await createI18n(lang)
  const tree = (
    rows: TimelineRecord[],
    messages: { turnId: string; messageId: string; text: string }[] = [],
  ) => (
    <I18nextProvider i18n={i18n}>
      <Timeline
        records={rows}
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
  const { container, byId } = await show([
    { ...row, id: 1, kind: 'user_message', body: { text: '**Hello**' } },
    agent(2, 'A first idea'),
    agent(3, '**The result**'),
    decision(4, 'allow_once'),
    end(5, 'completed'),
    { ...agent(6, 'Still working'), turnId: 'another' },
  ])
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
    const { byId } = await show([
      decision(1, 'allow_once'),
      decision(2, kind),
      end(3, 'cancelled'),
      { ...end(4, 'cancelled'), turnId: 'other' },
      { ...decision(5, kind), turnId: 'later' },
      { ...decision(6, 'allow_once'), turnId: 'later' },
      { ...end(7, 'cancelled'), turnId: 'later' },
      { ...decision(8, kind), turnId: 'failed' },
      { ...end(9, 'failed'), turnId: 'failed' },
    ])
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

it('renders unusually deep markup safely as text', async () => {
  const text = '> '.repeat(3000) + 'middle'
  const { container } = await show([agent(1, text)])
  expect(container.textContent!.includes('middle')).toBe(true)
  expect(container.querySelectorAll('blockquote').length).toBeLessThan(100)
})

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
