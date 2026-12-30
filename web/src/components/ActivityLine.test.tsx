import { render, screen } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { it, expect } from 'vitest'
import type { TurnCoverage } from '@nerveagents/protocol'
type SessionView = Parameters<typeof ActivityLine>[0]['view']
import { createI18n } from '../i18n/index.js'
import { ActivityLine } from './ActivityLine.js'

const view: SessionView = {
  session: undefined,
  records: [],
  turns: new Map(),
  pending: [],
  pendingRevision: '1',
  confirmed: '1',
  gapBefore: undefined,
  subscribed: true,
  loading: false,
  refreshing: false,

  hasMore: false,

  error: undefined,
}

it('does not advertise readiness while sending is blocked, retaining connection and loading status', async () => {
  const i18n = await createI18n('zh')
  const tree = (canSend: boolean, offline = false, refreshing = false) => (
    <I18nextProvider i18n={i18n}>
      <ActivityLine
        view={{ ...view, refreshing, confirmed: refreshing ? undefined : view.confirmed }}
        connected
        canSend={canSend}
        offline={offline}
      />
    </I18nextProvider>
  )
  const { rerender } = render(tree(false))
  expect(screen.queryByText('可以发送消息')).toBeNull()
  rerender(tree(false, true))
  expect(screen.getByText('机器离线，状态未知')).toBeVisible()
  rerender(tree(false, false, true))
  expect(screen.getByText('正在读取会话记录…')).toBeVisible()
  rerender(tree(true))
  expect(screen.getByText('可以发送消息')).toBeVisible()
})

it('shows only verified counts, never rolling titles', async () => {
  const at = '2026-12-01T12:00:00.000Z'
  const outcome = (turnId: string, coverage: TurnCoverage['body']['coverage']): TurnCoverage => ({
    kind: 'turn',
    turnId,
    revision: '1',
    body: { coverage },
  })
  const active: SessionView = {
    ...view,
    turns: new Map([
      ['previous', outcome('previous', 'incomplete')],
      ['t', outcome('t', 'complete')],
    ]),
    session: {
      id: 's',
      agent: 'codex',
      projectId: 'p',
      title: null,
      chosenOptions: {},
      options: null,
      currentTurn: { id: 't', index: 1, status: 'running', startedAt: at, endedAt: null },
      createdAt: at,
      updatedAt: at,
    },
    records: [
      {
        turnId: 't',
        at,
        recordId: '4',
        revision: '1',
        kind: 'segment',
        body: {
          calls: 2,
          running: 2,
          queued: 0,
          succeeded: 0,
          failed: 0,
          cancelled: 0,
          unknown: 0,
          approvals: 0,
          pending: 0,
          approved: 0,
          refused: 0,
          expired: 0,
          answered: 0,
          lastRecordId: '5',
        },
      },
    ],
  }
  const i18n = await createI18n('zh')
  const tree = (change: Partial<SessionView> = {}, connected = true) => (
    <I18nextProvider i18n={i18n}>
      <ActivityLine
        view={{ ...active, ...change }}
        connected={connected}
        canSend={false}
        offline={false}
      />
    </I18nextProvider>
  )
  const { rerender } = render(tree())
  expect(screen.getByText('2 项运行中')).toBeVisible()
  rerender(tree({ hasMore: true }))
  expect(screen.queryByText('2 项运行中')).toBeNull()
  rerender(tree({}, false))
  expect(screen.queryByText('2 项运行中')).toBeNull()
  rerender(tree({ subscribed: false }))
  expect(screen.queryByText('2 项运行中')).toBeNull()
  rerender(tree({ turns: new Map() }))
  expect(screen.queryByText('2 项运行中')).toBeNull()
  for (const state of ['pending', 'incomplete', 'unstarted', 'legacy'] as const) {
    rerender(tree({ turns: new Map([['t', outcome('t', state)]]) }))
    expect(screen.queryByText('2 项运行中'), state).toBeNull()
  }
  rerender(tree())
  expect(screen.getByText('2 项运行中')).toBeVisible()
})
