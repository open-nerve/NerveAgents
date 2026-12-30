import { render, screen } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { it, expect, vi } from 'vitest'
import type { SessionView } from '../session/useSession.js'
import { createI18n } from '../i18n/index.js'
import { ActivityLine } from './ActivityLine.js'

const view: SessionView = {
  session: undefined,
  records: [],
  messages: [],
  activities: [],
  usage: undefined,
  subscribed: true,
  loading: false,
  refreshing: false,
  loadingOlder: false,
  hasMore: false,
  removed: false,
  error: undefined,
  olderError: undefined,
  refresh: vi.fn(),
  loadOlder: vi.fn(),
  applyOptions: vi.fn(),
}

it('does not advertise readiness while sending is blocked, retaining connection and loading status', async () => {
  const i18n = await createI18n('zh')
  const tree = (canSend: boolean, offline = false, refreshing = false) => (
    <I18nextProvider i18n={i18n}>
      <ActivityLine view={{ ...view, refreshing }} connected canSend={canSend} offline={offline} />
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

it('keeps hidden characters in the tool title visible in both the text and its tooltip', async () => {
  const at = '2026-12-01T12:00:00.000Z'
  const active: SessionView = {
    ...view,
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
    activities: [
      {
        title: 'check\u202Efile\nname',
        kind: 'activity',
        toolCallId: 'tool',
        toolKind: 'run',
        status: 'in_progress',
      },
    ],
  }
  render(
    <I18nextProvider i18n={await createI18n('zh')}>
      <ActivityLine view={active} connected canSend={false} offline={false} />
    </I18nextProvider>,
  )
  const title = 'check⟦U+202E⟧file⟦U+000A⟧name'
  expect(screen.getByTitle(title)).toHaveTextContent(title)
})
