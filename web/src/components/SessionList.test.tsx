import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { CenterToWeb, Machine, Project, Session } from '@nerveagents/protocol'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { I18nextProvider } from 'react-i18next'
import { MemoryRouter } from 'react-router'
import { expect, it } from 'vitest'
import { me } from '../../test/browser.js'
import { server } from '../../test/server.js'
import type { LiveSocket, LiveStatus } from '../api/ws.js'
import { useMachineConnection } from '../api/machines.js'
import { AccountContext } from '../app/live.js'
import { createI18n, type Lang } from '../i18n/index.js'
import { SessionList } from './SessionList.js'

const box: Machine = {
  id: 'm',
  name: 'Box',
  status: 'online',
  agents: [],
  os: null,
  lastSeenAt: null,
  edgeVersion: null,
}
const project: Project = { id: 'p', machineId: box.id, name: 'Work', path: '/work' }
const when = '2026-07-08T08:15:00.000Z'
const row: Session = {
  id: 's1',
  projectId: project.id,
  title: 'Alpha',
  agent: 'codex',
  createdAt: when,
  updatedAt: when,
  options: null,
  chosenOptions: {},
  currentTurn: null,
}
const busy: Session = {
  ...row,
  id: 's2',
  title: 'Beta',
  updatedAt: '2026-07-08T08:16:00.000Z',
  chosenOptions: { model: 'fast' },
  currentTurn: { id: 't1', index: 1, startedAt: when, endedAt: null, status: 'running' },
}
const listPath = '*/api/projects/p/sessions'

function gate() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

function ConnectedList({ machine, project }: { machine: Machine; project: Project }) {
  const connected = useMachineConnection(machine.id) === 'online'
  return <SessionList machine={machine} project={project} connected={connected} />
}

async function view(lang: Lang = 'zh', machine = box) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const i18n = await createI18n(lang)
  const listeners = new Set<(event: CenterToWeb) => void>()
  const observers = new Set<() => void>()
  let status: LiveStatus = 'online'
  const live: LiveSocket = {
    start: () => () => {},
    subscribe: () => {
      throw new Error('lists do not watch individual sessions')
    },
    listen(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    onStatus(fn) {
      observers.add(fn)
      return () => observers.delete(fn)
    },
    getStatus: () => status,
  }
  const tree = (machine: Machine, shown = project) => (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <AccountContext.Provider value={{ me, live, signOut: () => {} }}>
          <MemoryRouter>
            <ConnectedList project={shown} machine={machine} />
          </MemoryRouter>
        </AccountContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>
  )
  const ui = render(tree(machine))
  return {
    change: (machine: Machine, shown?: Project) => ui.rerender(tree(machine, shown)),
    emit: (event: CenterToWeb) =>
      act(() => {
        for (const fn of listeners) fn(event)
      }),
    connection: (next: LiveStatus) =>
      act(() => {
        const previous = status
        status = next
        for (const fn of observers) fn()
        // Shell 在恢复时重新取所有活动页面。
        if (next === 'online' && previous === 'reconnecting') void client.invalidateQueries()
      }),
    client,
    listeners,
    observers,
    unmount: ui.unmount,
  }
}

const button = (name: string) => screen.getByRole('button', { name })
const dialog = () => within(screen.getByRole('dialog'))
const link = (name: string) => screen.findByRole('link', { name })

it('goes from loading to a retryable error to an empty list in English', async () => {
  let reads = 0
  server.use(
    http.get(listPath, () =>
      ++reads <= 2 ? HttpResponse.error() : HttpResponse.json({ items: [] }),
    ),
  )
  await view('en')
  expect(screen.getByRole('status')).toBeVisible()
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(reads).toBe(2)
  fireEvent.click(retry)
  await screen.findByText('No sessions yet')
  expect(reads).toBe(3)
})

it('keeps history navigable but marks active turns unknown until both connections recover', async () => {
  server.use(
    http.get(listPath, () => HttpResponse.json({ items: [busy, { ...row, title: null }] })),
  )
  const { connection, change } = await view('zh', { ...box, status: 'offline' })
  expect(await link('Beta')).toHaveAttribute('href', '/sessions/s2')
  expect(await link('未命名会话')).toHaveAttribute('href', '/sessions/s1')
  expect(screen.getByText('状态未知')).toBeVisible()
  expect(screen.getByText(/fast/)).toBeVisible()
  expect(button('新建会话')).toBeDisabled()
  change(box)
  expect(screen.getByText('运行中')).toBeVisible()
  connection('reconnecting')
  expect(screen.getByText('状态未知')).toBeVisible()
  expect(screen.queryByText('运行中')).toBeNull()
  expect(button('新建会话')).toBeDisabled()
  connection('online')
  await screen.findByText('运行中')
  expect(button('新建会话')).toBeEnabled()
})

it('renames by title and requires confirmation before deleting only the center copy', async () => {
  let current: Session[] = [row]
  const edits: unknown[] = []
  let deletions = 0
  server.use(
    http.get(listPath, () => HttpResponse.json({ items: current })),
    http.patch('*/api/sessions/s1', async ({ request }) => {
      edits.push(await request.json())
      current = [{ ...row, title: 'Gamma' }]
      return HttpResponse.json(current[0]!)
    }),
    http.delete('*/api/sessions/s1', () => {
      deletions++
      current = []
      return new HttpResponse(null, { status: 204 })
    }),
  )
  await view()
  await link('Alpha')
  fireEvent.click(button('改名 Alpha'))
  const input = dialog().getByRole('textbox', { name: '会话标题' })
  expect(input).toHaveValue('Alpha')
  fireEvent.change(input, { target: { value: '  Gamma  ' } })
  fireEvent.click(dialog().getByRole('button', { name: '保存' }))
  await link('Gamma')
  expect(edits).toEqual([{ title: 'Gamma' }])
  fireEvent.click(button('删除 Gamma'))
  expect(screen.getByRole('dialog')).toHaveTextContent('中心保存')
  expect(screen.getByRole('dialog')).toHaveTextContent('Codex 原生历史')
  fireEvent.click(dialog().getByRole('button', { name: '取消' }))
  expect(deletions).toBe(0)
  fireEvent.click(button('删除 Gamma'))
  fireEvent.click(dialog().getByRole('button', { name: '删除' }))
  await screen.findByText('还没有会话')
  expect(deletions).toBe(1)
})

it('preserves the draft on a failed edit and shows a failed deletion without losing the row', async () => {
  server.use(
    http.get(listPath, () => HttpResponse.json({ items: [row] })),
    http.patch('*/api/sessions/s1', () => HttpResponse.error()),
    http.delete('*/api/sessions/s1', () => new HttpResponse(null, { status: 503 })),
  )
  await view()
  await link('Alpha')
  fireEvent.click(button('改名 Alpha'))
  const input = dialog().getByRole('textbox')
  fireEvent.change(input, { target: { value: 'Proposed' } })
  fireEvent.click(dialog().getByRole('button', { name: '保存' }))
  await dialog().findByRole('alert')
  expect(input).toHaveValue('Proposed')
  fireEvent.click(dialog().getByRole('button', { name: '取消' }))
  fireEvent.click(button('删除 Alpha'))
  fireEvent.click(dialog().getByRole('button', { name: '删除' }))
  await dialog().findByRole('alert')
  expect(await link('Alpha')).toBeVisible()
})

it('merges pushes with a pending snapshot, deduplicates them and ignores other projects', async () => {
  const started = gate(),
    response = gate()
  server.use(
    http.get(listPath, async () => {
      started.release()
      await response.wait
      return HttpResponse.json({ items: [row] })
    }),
  )
  const { emit, unmount, listeners, observers, client } = await view()
  await started.wait
  emit({ type: 'session', session: busy })
  emit({ type: 'session', session: busy })
  emit({ type: 'session', session: { ...busy, projectId: 'other', id: 's3', title: 'Outside' } })
  emit({ type: 'session_removed', sessionId: row.id })
  response.release()
  await link('Beta')
  expect(screen.getAllByRole('link')).toHaveLength(1)
  emit({
    type: 'session',
    session: {
      ...busy,
      title: 'New',
      currentTurn: { ...busy.currentTurn!, status: 'awaiting_approval' },
    },
  })
  await link('New')
  expect(screen.getByText('等待审批')).toBeVisible()
  emit({ type: 'session', session: { ...row, id: busy.id } })
  expect(client.getQueryData(['sessions', project.id])).toMatchObject([{ title: 'New' }])
  emit({ type: 'session_removed', sessionId: busy.id })
  await screen.findByText('还没有会话')
  emit({ type: 'session', session: busy })
  expect(client.getQueryData(['sessions', project.id])).toEqual([])
  unmount()
  expect(listeners.size).toBe(0)
  expect(observers.size).toBe(0)
})

it('reorders a new push by update time, leaves a rename in place and clears the old project', async () => {
  server.use(
    http.get(listPath, () => HttpResponse.json({ items: [row] })),
    http.get('*/api/projects/p2/sessions', () => HttpResponse.json({ items: [] })),
  )
  const { emit, change } = await view()
  await link('Alpha')
  emit({ type: 'session', session: busy })
  await link('Beta')
  emit({ type: 'session', session: { ...row, title: 'Renamed' } })
  await link('Renamed')
  expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['Beta', 'Renamed'])
  change(box, { ...project, id: 'p2' })
  await screen.findByText('还没有会话')
  emit({ type: 'session', session: busy })
  expect(screen.queryByRole('link')).toBeNull()
})

it('takes a fresh snapshot if the first request is still in flight on reconnect', async () => {
  let reads = 0
  const started = gate(),
    first = gate()
  server.use(
    http.get(listPath, async () => {
      if (++reads === 1) {
        started.release()
        await first.wait
        return HttpResponse.json({ items: [row] })
      }
      return HttpResponse.json({ items: [busy] })
    }),
  )
  const { connection, client } = await view()
  await started.wait
  connection('reconnecting')
  connection('online')
  try {
    await link('Beta')
  } finally {
    first.release()
  }
  await waitFor(() => expect(client.isFetching()).toBe(0))
  expect(screen.queryByText('Alpha')).toBeNull()
})

it('does not undo a newer title when the old PATCH completes and the refresh fails', async () => {
  const started = gate(),
    response = gate()
  let initial = true
  server.use(
    http.get(listPath, () =>
      initial ? HttpResponse.json({ items: [row] }) : HttpResponse.error(),
    ),
    http.patch('*/api/sessions/s1', async () => {
      started.release()
      await response.wait
      return HttpResponse.json({ ...row, title: 'Old response' })
    }),
  )
  const { emit, client } = await view()
  await link('Alpha')
  fireEvent.click(button('改名 Alpha'))
  fireEvent.change(dialog().getByRole('textbox'), { target: { value: 'Old response' } })
  fireEvent.click(dialog().getByRole('button', { name: '保存' }))
  await started.wait
  initial = false
  emit({ type: 'session', session: { ...row, title: 'Newer' } })
  await link('Newer')
  response.release()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await screen.findByRole('alert')
  expect(client.isFetching()).toBe(0)
  expect(await link('Newer')).toBeVisible()
})

it('renders a bounded page from ten thousand sessions in center order, with keyboard navigation', async () => {
  const items = Array.from({ length: 10_005 }, (_, i) => ({
    ...row,
    id: 'history-' + i,
    title: 'History ' + i,
  }))
  let requests = 0
  server.use(
    http.get(listPath, () => {
      requests++
      return HttpResponse.json({ items })
    }),
  )
  await view()
  await screen.findByText('History 0', undefined, { timeout: 5000 })
  const links = screen.getAllByRole('link')
  expect(links).toHaveLength(40)
  expect(links[0]).toHaveTextContent(/^History 0$/)
  expect(links.at(-1)).toHaveTextContent(/^History 39$/)
  expect(button('上一页')).toBeDisabled()
  fireEvent.click(button('下一页'))
  expect(await link('History 40')).toBeVisible()
  expect(screen.getByRole('heading', { name: '会话' })).toHaveFocus()
  expect(screen.queryByText('History 0')).toBeNull()
  fireEvent.click(button('上一页'))
  expect(await link('History 0')).toBeVisible()
  expect(requests).toBe(1)
}, 10000)

it.each([204, 404])(
  'does not restore a deleted session after status %i, even on a stale refresh',
  async (status) => {
    server.use(
      http.get(listPath, () => HttpResponse.json({ items: [row, busy] })),
      http.delete('*/api/sessions/s1', () =>
        status === 204
          ? new HttpResponse(null, { status })
          : HttpResponse.json({ error: { code: 'session_not_found' } }, { status }),
      ),
    )
    const { client } = await view()
    await link('Alpha')
    fireEvent.click(button('删除 Alpha'))
    fireEvent.click(dialog().getByRole('button', { name: '删除' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => {
      await client.invalidateQueries()
    })
    expect(client.getQueryData(['sessions', project.id])).toEqual([busy])
    expect(screen.queryByText('Alpha')).toBeNull()
  },
)

it('remembers the new title when the subsequent read fails and no push arrives', async () => {
  let edited = false
  server.use(
    http.get(listPath, () => (edited ? HttpResponse.error() : HttpResponse.json({ items: [row] }))),
    http.patch('*/api/sessions/s1', () => {
      edited = true
      return HttpResponse.json({ ...row, title: 'Edited' })
    }),
  )
  await view()
  await link('Alpha')
  fireEvent.click(button('改名 Alpha'))
  fireEvent.change(dialog().getByRole('textbox'), { target: { value: 'Edited' } })
  fireEvent.click(dialog().getByRole('button', { name: '保存' }))
  await screen.findByRole('alert')
  expect(await link('Edited')).toBeVisible()
})

it('keeps the last row dialog and its draft mounted when a push moves it to another page', async () => {
  const items = Array.from({ length: 40 }, (_, i) => ({
    ...row,
    id: 'history-' + i,
    title: 'History ' + i,
  }))
  server.use(http.get(listPath, () => HttpResponse.json({ items })))
  const { emit } = await view()
  await screen.findByText('History 39')
  fireEvent.click(button('改名 History 39'))
  const input = dialog().getByRole('textbox')
  fireEvent.change(input, { target: { value: 'Draft' } })
  emit({ type: 'session', session: busy })
  await screen.findByText('第 1–40 条，共 41 条')
  expect(input).toBeInTheDocument()
  expect(input).toHaveValue('Draft')
  fireEvent.click(dialog().getByRole('button', { name: '取消' }))
  expect(await link('History 39')).toBeVisible()
  expect(screen.getByText('第 41–41 条，共 41 条')).toBeVisible()
})

it('shows the newest page after an uncertain create result on a later page', async () => {
  const items = Array.from({ length: 41 }, (_, i) => ({
    ...row,
    id: 'history-' + i,
    title: 'History ' + i,
  }))
  server.use(
    http.get(listPath, () => HttpResponse.json({ items })),
    http.get('*/api/projects/p/options', () =>
      HttpResponse.json({ model: null, effort: null, mode: null }),
    ),
    http.post(listPath, () => HttpResponse.error()),
  )
  await view()
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }))
  expect(screen.getByText('History 40')).toBeInTheDocument()
  fireEvent.click(button('新建会话'))
  fireEvent.click(await dialog().findByRole('button', { name: '创建' }))
  await screen.findByText(/先查看会话列表/)
  fireEvent.click(dialog().getByRole('button', { name: '查看会话列表' }))
  expect(await link('History 0')).toBeVisible()
  expect(screen.queryByText('History 40')).toBeNull()
})

it('pauses writes without losing a title draft when the list refresh fails', async () => {
  let failed = false
  server.use(
    http.get(listPath, () => (failed ? HttpResponse.error() : HttpResponse.json({ items: [row] }))),
  )
  const { client } = await view()
  await link('Alpha')
  fireEvent.click(button('改名 Alpha'))
  const title = dialog().getByRole('textbox')
  fireEvent.change(title, { target: { value: 'Draft' } })
  failed = true
  await act(() => client.invalidateQueries({ queryKey: ['sessions'] }))
  await screen.findByText('暂时连不上中心')
  expect(title).toHaveValue('Draft')
  expect(dialog().getByRole('button', { name: '保存' })).toBeDisabled()
  expect(button('新建会话')).toBeDisabled()
  failed = false
  await act(() => client.invalidateQueries({ queryKey: ['sessions'] }))
  await waitFor(() => expect(dialog().getByRole('button', { name: '保存' })).toBeEnabled())
  expect(title).toHaveValue('Draft')
})
