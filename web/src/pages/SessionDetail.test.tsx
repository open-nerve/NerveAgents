import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { it, expect, vi } from 'vitest'
import type { Machine, Session, ToolRow, SegmentRow } from '@nerveagents/protocol'
import { http, HttpResponse } from 'msw'
import { server } from '../../test/server.js'
import { signedIn, openPage } from '../../test/browser.js'
import { remember } from '../app/preferences.js'

const at = '2026-12-30T00:00:00.000Z'
const session: Session = {
  id: 's',
  projectId: 'p',
  agent: 'codex',
  title: 'Example',
  chosenOptions: {},
  currentTurn: null,
  options: null,
  createdAt: at,
  updatedAt: at,
}
const machine: Machine = {
  id: 'm',
  status: 'online',
  name: 'Work',
  os: null,
  edgeVersion: null,
  lastSeenAt: at,
  agents: [],
  toolReaders: [{ kind: 'command', runtime: 'input', history: 'input_output' }],
}
const version = { view: 2, epoch: 'example', revision: '10' } as const
const base = { recordId: '10', revision: '10', at, turnId: 't' }
const card: SegmentRow = {
  ...base,
  kind: 'segment',
  body: {
    calls: 1,
    queued: 0,
    running: 0,
    succeeded: 1,
    failed: 0,
    cancelled: 0,
    unknown: 0,
    approvals: 0,
    pending: 0,
    approved: 0,
    refused: 0,
    expired: 0,
    answered: 0,
    lastRecordId: '10',
    closedBy: '11',
  },
}
const preview = "/bin/bash -lc 'ls -a; head -100 README* | head -120'"
const row: ToolRow = {
  ...base,
  kind: 'tool_call',
  segmentId: '10',
  body: {
    callKey: 'call',
    summary: {
      action: 'run_command',
      preview,
      status: 'succeeded',
      runtime: 'input',
      history: 'input_output',
    },
    reader: 'command',
    availability: 'available',
    approvals: [],
  },
}
const page = { first: '10', last: '10', hasBefore: false, hasAfter: false }
const detail = {
  source: 'history',
  nativeCoverage: 'unknown',
  truncated: false,
  capturedAt: at,
  blocks: [{ kind: 'output', state: 'present', text: 'EXCLUSIVE_IN_MEMORY' }],
}

it('只有发起页点击后才读取，不预取、不保存，机器离线后立即清除', async () => {
  const connections = signedIn()
  remember('scope', '1')
  const requests: { body: unknown; query: string }[] = []
  const errors = vi.spyOn(console, 'error')
  const log = vi.spyOn(console, 'log')
  const storage = vi.spyOn(Storage.prototype, 'setItem')
  server.use(
    http.get('*/api/projects/p', () =>
      HttpResponse.json({ id: 'p', name: 'Sample', machineId: 'm', path: '/work' }),
    ),
    http.get('*/api/machines/m', () => HttpResponse.json(machine)),
    http.get('*/api/projects/p/options', () =>
      HttpResponse.json({ model: null, effort: null, mode: null }),
    ),
    http.get('*/api/sessions/s/records', () =>
      HttpResponse.json({ ...version, records: [card], turns: [], segments: [], page }),
    ),
    http.get('*/api/sessions/s/segments/10/records', () =>
      HttpResponse.json({ ...version, records: [row], segment: card, page }),
    ),
    http.get('*/api/sessions/s/approvals/pending', () =>
      HttpResponse.json({ ...version, records: [], page: { hasBefore: false, hasAfter: false } }),
    ),
    http.post('*/api/sessions/s/tools/call/detail', async ({ request }) => {
      requests.push({ body: await request.json(), query: new URL(request.url).search })
      return HttpResponse.json({
        view: 2,
        epoch: 'example',
        callKey: 'call',
        sessionId: 's',
        ok: true,
        detail,
      })
    }),
  )
  const mount = async () => {
    const previous = connections.length
    const root = await openPage('/sessions/s')
    const page = within(root.container)
    await waitFor(() =>
      expect(
        connections.length > previous &&
          connections.at(-1)?.sent.some((s) => JSON.parse(s).type === 'subscribe'),
      ).toBe(true),
    )
    const socket = connections.at(-1)!
    act(() => socket.push({ ...version, type: 'subscribed', session }))
    fireEvent.click(await page.findByRole('button', { name: '1 次工具调用' }))
    const button = await page.findByRole('button', { name: /执行命令.*成功/ })
    expect(button.textContent).toBe(preview)
    expect(button.title).toContain(preview)
    fireEvent.mouseOver(button)
    return { page, button, socket }
  }
  const a = await mount()
  const b = await mount()
  expect(requests).toHaveLength(0)
  a.button.focus()
  fireEvent.click(a.button)
  await a.page.findByText('EXCLUSIVE_IN_MEMORY')
  expect(b.page.queryByRole('dialog')).toBeNull()
  expect(b.page.queryByText('EXCLUSIVE_IN_MEMORY')).toBeNull()
  expect(requests).toEqual([{ body: { view: 2, epoch: 'example' }, query: '' }])
  expect(a.button).toHaveAttribute('aria-expanded', 'true')
  expect(a.button.textContent).toBe(preview)
  expect(a.button.closest('.na-tool')).toContainElement(a.page.getByText('EXCLUSIVE_IN_MEMORY'))
  expect(a.page.queryByRole('dialog')).toBeNull()
  fireEvent.click(a.button)
  expect(a.button).toHaveAttribute('aria-expanded', 'false')
  await waitFor(() => expect(a.button).toHaveFocus())
  expect(screen.queryByText('EXCLUSIVE_IN_MEMORY')).toBeNull()
  fireEvent.click(a.button)
  await a.page.findByText('EXCLUSIVE_IN_MEMORY')
  act(() => a.socket.push({ type: 'machine', machine: { ...machine, status: 'offline' } }))
  await waitFor(() => expect(a.button).toHaveAttribute('aria-expanded', 'false'))
  expect(a.page.queryByText('EXCLUSIVE_IN_MEMORY')).toBeNull()
  expect(a.page.queryByText(/机器离线，恢复连接/)).toBeNull()
  fireEvent.click(a.button)
  await a.page.findByText(/机器离线，恢复连接/)
  expect(a.button.textContent).toBe(preview)
  expect(a.page.queryByRole('button', { name: '重试' })).toBeNull()
  fireEvent.keyDown(a.button, { key: 'Escape' })
  expect(a.button).toHaveAttribute('aria-expanded', 'false')
  act(() => a.socket.push({ type: 'machine', machine }))
  await a.page.findByRole('button', { name: /执行命令.*成功/ })
  expect(requests).toHaveLength(2)
  fireEvent.click(a.button)
  await a.page.findByText('EXCLUSIVE_IN_MEMORY')
  const group = a.page.getByRole('button', { name: '1 次工具调用' })
  fireEvent.click(group)
  fireEvent.click(group)
  expect(a.page.queryByText('EXCLUSIVE_IN_MEMORY')).toBeNull()
  expect(requests).toHaveLength(3)
  expect(location.href).not.toContain('EXCLUSIVE_IN_MEMORY')
  for (const spy of [storage, errors, log])
    for (const args of spy.mock.calls)
      expect(args.map(String).join('')).not.toContain('EXCLUSIVE_IN_MEMORY')
})
