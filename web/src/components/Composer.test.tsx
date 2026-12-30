import { render, screen, fireEvent } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import type { Session } from '@nerveagents/protocol'
import { createI18n } from '../i18n/index.js'
import { Composer, OperationFeedback } from './Composer.js'
import type { useActions } from '../session/useActions.js'

const at = '2026-12-01T12:00:00.000Z'
const session: Session = {
  id: 's',
  agent: 'codex',
  projectId: 'p',
  title: null,
  chosenOptions: {},
  options: null,
  currentTurn: { id: 't', index: 1, status: 'running', startedAt: at, endedAt: null },
  createdAt: at,
  updatedAt: at,
}

const controls: ReturnType<typeof useActions> = {
  draft: 'draft',
  sending: false,
  cancelling: false,
  changing: undefined,
  error: undefined,
  failures: [],
  waiting: new Set(),
  send: vi.fn(),
  cancel: vi.fn(),
  answer: vi.fn(),
  canAnswer: vi.fn(),
  dismiss: vi.fn(),
  setDraft: vi.fn(),
  choose: vi.fn(),
}

it('explains why a running turn accepts a draft but Enter does not send', async () => {
  const send = vi.fn()
  render(
    <I18nextProvider i18n={await createI18n('zh')}>
      <Composer
        session={session}
        actions={{ ...controls, send }}
        online
        canSend
        options={undefined}
        invalid={false}
      />
    </I18nextProvider>,
  )
  const input = screen.getByRole('textbox')
  expect(input).toBeEnabled()
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true)
  expect(send).not.toHaveBeenCalled()
  expect(screen.queryByText(/回车发送/)).toBeNull()
  expect(screen.getByText(/本回合结束后再发送/)).toBeVisible()
})

it('lets the author read and dismiss an unconfirmed prompt without a resend shortcut', async () => {
  const dismiss = vi.fn()
  render(
    <I18nextProvider i18n={await createI18n('zh')}>
      <OperationFeedback
        actions={{
          ...controls,
          failures: [
            { id: 1, action: 'prompt', text: 'check this message', status: 'unknown', dismiss },
          ],
        }}
        enabled
        invalid={false}
        running={false}
      />
    </I18nextProvider>,
  )
  expect(screen.getByText('check this message')).toBeVisible()
  expect(screen.getByText('操作结果未知。')).toBeVisible()
  expect(screen.queryByRole('button', { name: '重新发送' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '收起提示' }))
  expect(dismiss).toHaveBeenCalledTimes(1)
})
