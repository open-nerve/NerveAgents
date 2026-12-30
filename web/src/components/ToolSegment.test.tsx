import { fireEvent, render, screen } from '@testing-library/react'
import type { ApprovalRow, SegmentRow, ToolRow, ToolStatus } from '@nerveagents/protocol'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n/index.js'
import { SegmentHeading, ToolLine } from './ToolSegment.js'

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
        action: 'run_test',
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
    expect(screen.getByText(text)).toBeVisible()
    expect(screen.getByText('执行测试')).toBeVisible()
    expect(screen.getByText('source/目录/compile.ts')).toBeVisible()
  }
  rerender(tree('running', false))
  expect(screen.getByText('运行中 · 待同步')).toBeVisible()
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
