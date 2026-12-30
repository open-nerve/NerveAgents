import { signedIn, openPage } from '../../test/browser.js'
import { remember } from '../app/preferences.js'
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router'
import { I18nextProvider } from 'react-i18next'
import { expect, it } from 'vitest'
import { http, HttpResponse } from 'msw'
import type { Machine, Project } from '@nerveagents/protocol'
import { createI18n } from '../i18n/index.js'
import { server } from '../../test/server.js'
import { NewSession, NewSessionBlock } from './NewSessionDialog.js'

const box: Machine = {
  id: 'm1',
  name: 'Test',
  os: null,
  edgeVersion: '0.1.0',
  lastSeenAt: null,
  status: 'online',
  agents: [],
}
const project: Project = { id: 'p1', name: 'Work', machineId: box.id, path: '/work' }
const options = {
  model: {
    current: 'standard',
    choices: [
      { value: 'standard', label: 'Standard' },
      { value: 'large', label: 'Large' },
    ],
  },
  effort: { current: 'normal', choices: [{ value: 'normal', label: 'Normal' }] },
  mode: { current: 'ask', choices: [{ value: 'ask', label: 'Ask' }] },
}
async function view(overrides: Partial<Machine> = {}) {
  const i18n = await createI18n('zh')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const tree = (machine: Machine, p = project) => (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <BrowserRouter>
          <NewSession project={p} machine={machine} connected />
          <NewSessionBlock machine={machine} />
        </BrowserRouter>
      </QueryClientProvider>
    </I18nextProvider>
  )
  const ui = render(tree({ ...box, ...overrides }))
  const change = (m: Machine, p?: Project) => ui.rerender(tree(m, p))
  return { change }
}
const start = () => screen.getByRole('button', { name: '新建会话' })
const dialog = () => within(screen.getByRole('dialog'))
it.each<[Partial<Machine>, RegExp]>([
  [{ status: 'offline' }, /机器已离线/],
  [{ status: 'needs_upgrade' }, /升级/],
  [{ agents: [{ kind: 'codex', installed: false }] }, /找不到 Codex CLI/],
  [{ agents: [{ kind: 'codex', installed: true, signedIn: false }] }, /没有登录/],
  [
    { agents: [{ kind: 'codex', installed: true, version: '1.0.0', minVersion: '2.0.0' }] },
    /版本过低/,
  ],
])('disables creation and explains why until the machine is available (%j)', async (m, reason) => {
  const { change } = await view(m)
  expect(start()).toBeDisabled()
  expect(screen.getByText(reason)).toBeVisible()
  change(box)
  expect(start()).toBeEnabled()
})
it('requests options when opened, posts all selected values once and visits the session', async () => {
  let agent: string | null = null
  const posted: unknown[] = []
  const keys: string[] = []
  server.use(
    http.get('*/api/projects/p1/options', ({ request }) => {
      agent = new URL(request.url).searchParams.get('agent')
      return HttpResponse.json(options)
    }),
    http.post('*/api/projects/p1/sessions', async ({ request }) => {
      keys.push(request.headers.get('Idempotency-Key') ?? '')
      posted.push(await request.json())
      return HttpResponse.json({ id: 's1' }, { status: 201 })
    }),
  )
  await view()
  expect(agent).toBeNull()
  fireEvent.click(start())
  const model = await screen.findByRole('combobox', { name: '模型' })
  expect(agent).toBe('codex')
  expect(model).toHaveValue('standard')
  expect(screen.getByRole('combobox', { name: '强度' })).toHaveValue('normal')
  expect(screen.getByRole('combobox', { name: '档位' })).toHaveValue('ask')
  fireEvent.change(model, { target: { value: 'large' } })
  const button = dialog().getByRole('button', { name: '创建' })
  fireEvent.click(button)
  expect(button).toBeDisabled()
  fireEvent.click(button)
  await waitFor(() => expect(location.pathname).toBe('/sessions/s1'))
  expect(posted).toEqual([
    { agent: 'codex', options: { model: 'large', effort: 'normal', mode: 'ask' } },
  ])
  expect(keys[0]).toBeTruthy()
})
it('isolates projects, retries option errors and closes on disconnection', async () => {
  let calls = 0
  server.use(
    http.get('*/api/projects/p1/options', () =>
      !calls++ ? HttpResponse.error() : HttpResponse.json(options),
    ),
    http.get('*/api/projects/p2/options', () => HttpResponse.json({ ...options, model: null })),
  )
  const { change } = await view()
  fireEvent.click(start())
  fireEvent.click(await screen.findByRole('button', { name: '重试' }))
  await screen.findByRole('combobox', { name: '模型' })
  change(box, { ...project, id: 'p2' })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(start())
  await screen.findByRole('combobox', { name: '档位' })
  expect(screen.queryByRole('combobox', { name: '模型' })).toBeNull()
  change({ ...box, status: 'offline' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(start()).toBeDisabled()
})
it('does not create a duplicate when a response is lost twice', async () => {
  let calls = 0
  server.use(
    http.get('*/api/projects/p1/options', () =>
      HttpResponse.json({ model: null, effort: null, mode: null }),
    ),
    http.post('*/api/projects/p1/sessions', () => {
      calls++
      return HttpResponse.error()
    }),
  )
  await view()
  fireEvent.click(start())
  fireEvent.click(await screen.findByRole('button', { name: '创建' }))
  await screen.findByRole('alert')
  expect(calls).toBe(2)
  expect(screen.queryByRole('button', { name: '创建' })).toBeNull()
  expect(screen.getByText(/先查看会话列表/)).toBeVisible()
})
it('requires a replacement for an invalid mode and lets the user recover after a rejection', async () => {
  server.use(
    http.get('*/api/projects/p1/options', () =>
      HttpResponse.json({ ...options, mode: { ...options.mode, current: 'other' } }),
    ),
    http.post('*/api/projects/p1/sessions', () =>
      HttpResponse.json({ error: { code: 'project_not_found' } }, { status: 404 }),
    ),
  )
  await view()
  fireEvent.click(start())
  const submit = await screen.findByRole('button', { name: '创建' })
  expect(submit).toBeDisabled()
  fireEvent.change(screen.getByRole('combobox', { name: '档位' }), { target: { value: 'ask' } })
  expect(submit).toBeEnabled()
  fireEvent.click(submit)
  await screen.findByRole('alert')
  expect(submit).toBeEnabled()
  expect(screen.getByRole('combobox', { name: '档位' })).toHaveValue('ask')
})

it('keeps a submitted creation through a brief machine disconnect', async () => {
  let release!: () => void
  const pending = new Promise<void>((r) => {
    release = r
  })
  let calls = 0
  server.use(
    http.get('*/api/projects/p1/options', () => HttpResponse.json(options)),
    http.post('*/api/projects/p1/sessions', async () => {
      calls++
      await pending
      return HttpResponse.json({ id: 's2' })
    }),
  )
  const { change } = await view()
  fireEvent.click(start())
  fireEvent.click(await screen.findByRole('button', { name: '创建' }))
  await waitFor(() => expect(calls).toBe(1))
  change({ ...box, status: 'offline' })
  change(box)
  release()
  expect(screen.getByRole('dialog')).toBeVisible()
  await waitFor(() => expect(location.pathname).toBe('/sessions/s2'))
  expect(calls).toBe(1)
})

it('refreshes a slow first list to verify creation after losing both responses', async () => {
  signedIn()
  remember('scope', '1')
  let release!: () => void
  const slow = new Promise<void>((r) => {
    release = r
  })
  let reads = 0
  const when = new Date().toISOString()
  const result = {
    id: 's3',
    projectId: 'p1',
    title: 'Recovered',
    agent: 'codex',
    options: null,
    chosenOptions: {},
    currentTurn: null,
    createdAt: when,
    updatedAt: when,
  }
  server.use(
    http.get('*/api/projects/p1', () => HttpResponse.json(project)),
    http.get('*/api/machines/m1', () => HttpResponse.json(box)),
    http.get('*/api/projects/p1/options', () => HttpResponse.json(options)),
    http.get('*/api/projects/p1/sessions', async () => {
      if (!reads++) {
        await slow
        return HttpResponse.json({ items: [] })
      }
      return HttpResponse.json({ items: [result] })
    }),
    http.post('*/api/projects/p1/sessions', () => HttpResponse.error()),
  )
  await openPage('/projects/p1')
  try {
    await waitFor(() => expect(reads).toBe(1))
    fireEvent.click(start())
    fireEvent.click(await screen.findByRole('button', { name: '创建' }))
    await screen.findByText(/先查看会话列表/)
    fireEvent.click(dialog().getAllByRole('button', { name: '关闭' })[0]!)
  } finally {
    release()
  }
  expect(await screen.findByRole('link', { name: 'Recovered' })).toBeVisible()
})

it('discards choices on machine loss after a rejected creation', async () => {
  server.use(
    http.get('*/api/projects/p1/options', () => HttpResponse.json(options)),
    http.post('*/api/projects/p1/sessions', () =>
      HttpResponse.json({ error: { code: 'machine_offline' } }, { status: 409 }),
    ),
  )
  const { change } = await view()
  fireEvent.click(start())
  fireEvent.click(await screen.findByRole('button', { name: '创建' }))
  await screen.findByRole('alert')
  change({ ...box, status: 'offline' })
  change(box)
  expect(screen.queryByRole('dialog')).toBeNull()
  server.use(
    http.get('*/api/projects/p1/options', () => HttpResponse.json({ ...options, mode: null })),
  )
  fireEvent.click(start())
  await screen.findByRole('combobox', { name: '模型' })
  expect(screen.queryByRole('combobox', { name: '档位' })).toBeNull()
})

it('refreshes choices before retrying a creation rejected across a machine reconnect', async () => {
  let finish!: () => void
  const wait = new Promise<void>((resolve) => {
    finish = resolve
  })
  let begun = false
  server.use(
    http.get('*/api/projects/p1/options', () => HttpResponse.json(options)),
    http.post('*/api/projects/p1/sessions', async () => {
      begun = true
      await wait
      return HttpResponse.json({ error: { code: 'machine_offline' } }, { status: 409 })
    }),
  )
  const { change } = await view()
  fireEvent.click(start())
  fireEvent.click(await screen.findByRole('button', { name: '创建' }))
  try {
    await waitFor(() => expect(begun).toBe(true))
    change({ ...box, status: 'offline' })
    server.use(
      http.get('*/api/projects/p1/options', () => HttpResponse.json({ ...options, mode: null })),
    )
    change(box)
  } finally {
    finish()
  }
  await screen.findByRole('alert')
  await waitFor(() => expect(dialog().getByRole('button', { name: '创建' })).toBeEnabled())
  expect(screen.queryByRole('combobox', { name: '档位' })).toBeNull()
})

it.each(['project', 'machine'])(
  'keeps the submitted dialog when a %s refresh fails',
  async (resource) => {
    signedIn()
    remember('scope', '1')
    let release!: () => void
    const pending = new Promise<void>((r) => {
      release = r
    })
    let calls = 0
    server.use(
      http.get('*/api/projects/p1', () => HttpResponse.json(project)),
      http.get('*/api/machines/m1', () => HttpResponse.json(box)),
      http.get('*/api/projects/p1/options', () => HttpResponse.json(options)),
      http.get('*/api/projects/p1/sessions', () => HttpResponse.json({ items: [] })),
      http.post('*/api/projects/p1/sessions', async () => {
        calls++
        await pending
        return HttpResponse.error()
      }),
    )
    await openPage('/projects/p1')
    fireEvent.click(await screen.findByRole('button', { name: '新建会话' }))
    fireEvent.click(await screen.findByRole('button', { name: '创建' }))
    try {
      await waitFor(() => expect(calls).toBe(1))
      const url = resource === 'project' ? '*/api/projects/p1' : '*/api/machines/m1'
      server.use(http.get(url, () => HttpResponse.error()))
      fireEvent(window, new Event(resource === 'project' ? 'focus' : 'visibilitychange'))
      await screen.findByText('暂时连不上中心')
      expect(screen.getByRole('dialog')).toBeVisible()
      expect(screen.queryByText('在线')).toBeNull()
    } finally {
      release()
    }
    await dialog().findByText(/先查看会话列表/)
    expect(calls).toBe(2)
    fireEvent.click(dialog().getByRole('button', { name: '查看会话列表' }))
    expect(start()).toBeDisabled()
    expect(screen.getByRole('button', { name: '改名' })).toBeDisabled()
    server.use(
      http.get('*/api/projects/p1', () => HttpResponse.json(project)),
      http.get('*/api/machines/m1', () => HttpResponse.json(box)),
    )
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(start()).toBeEnabled())
    expect(calls).toBe(2)
  },
)
