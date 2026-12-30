import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it, vi } from 'vitest'
import type { ErrorCode, Machine, Project } from '@nerveagents/protocol'
import { openPage, signedIn } from '../../test/browser.js'
import { server } from '../../test/server.js'
import { remember } from '../app/preferences.js'
import { api } from '../api/client.js'

const machine: Machine = {
  id: 'm1',
  name: 'Studio',
  status: 'online',
  os: null,
  edgeVersion: '0.1.0',
  lastSeenAt: null,
  agents: [],
}
const shop: Project = { id: 'p1', machineId: machine.id, name: '商店', path: '/repo/小 商店' }
const list = '*/api/machines/m1/projects'
const detail = '*/api/projects/p1'
const failure = (code: ErrorCode, status = 400) =>
  HttpResponse.json({ error: { code, message: 'untranslated' } }, { status })

function start(status: Machine['status'] = 'online') {
  remember('scope', '1')
  const sockets = signedIn()
  server.use(
    http.get('*/api/machines/m1', () => HttpResponse.json({ ...machine, status })),
    http.get(detail, () => HttpResponse.json(shop)),
    http.get(list, () => HttpResponse.json({ items: [shop] })),
  )
  return sockets
}

function gate() {
  let resume!: () => void
  const wait = new Promise<void>((resolve) => {
    resume = resolve
  })
  return { wait, resume }
}

const dialog = () => within(screen.getByRole('dialog'))
const add = () => screen.getByRole('button', { name: '添加项目' })

async function openAdd() {
  await openPage('/machines/m1')
  fireEvent.click(await screen.findByRole('button', { name: '添加项目' }))
  const path = dialog().getByRole('textbox', { name: '目录路径' })
  const submit = dialog().getByRole('button', { name: '添加项目' })
  return { path, submit }
}

it('sends the original directory with one request id and shows the resolved path from the server', async () => {
  start()
  const requests: { body: unknown; key: string | null }[] = []
  let projects: Project[] = []
  const delayed = gate()
  server.use(
    http.get(list, () => HttpResponse.json({ items: projects })),
    http.post(list, async ({ request }) => {
      requests.push({ body: await request.json(), key: request.headers.get('Idempotency-Key') })
      projects = [shop]
      if (requests.length === 1) return HttpResponse.error()
      await delayed.wait
      return HttpResponse.json(shop, { status: 201 })
    }),
  )
  await openPage('/machines/m1', 'zh', '/lab/')
  fireEvent.click(await screen.findByRole('button', { name: '我知道了' }))
  await screen.findByText('还没有项目')
  fireEvent.click(add())
  const path = dialog().getByLabelText('目录路径')
  const submit = dialog().getByRole('button', { name: '添加项目' })
  expect(submit).toBeDisabled()
  const value = ' ~/源 码/链接/../商店 '
  fireEvent.change(path, { target: { value } })
  fireEvent.click(submit)
  fireEvent.click(submit)
  await waitFor(() => expect(requests.length).toBe(2))
  expect(path).toBeDisabled()
  expect(submit).toBeDisabled()
  delayed.resume()
  const projectLink = await screen.findByRole('link', { name: /商店/ })
  expect(projectLink).toHaveAttribute('href', '/lab/projects/p1')
  expect(projectLink).toHaveTextContent(shop.path)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(requests[0]?.body).toEqual({ path: value })
  expect(requests[0]?.key).toBeTruthy()
  expect(requests[0]?.key === requests[1]?.key).toBe(true)
  expect(JSON.stringify(localStorage)).not.toContain('商店')
  fireEvent.click(projectLink)
  await screen.findByRole('heading', { name: shop.name })
  expect(screen.getByText(shop.path)).toBeVisible()
  expect(screen.getByRole('link', { name: machine.name })).toHaveAttribute(
    'href',
    '/lab/machines/m1',
  )
})

it.each([
  ['dir_not_found', '找不到这个目录', '请核对路径'],
  ['dir_not_a_directory', '非目录项', '请选择项目所在的目录'],
  ['dir_not_allowed', '超出允许范围', '核对目录权限'],
  ['dir_not_responding', '目录没有响应', '请检查网络盘'],
  ['dir_duplicate', '已有项目使用这个目录', '请打开已有项目'],
] as const)('explains %s and preserves the typed path', async (code, what, action) => {
  start()
  server.use(http.post(list, () => failure(code)))
  const { path, submit } = await openAdd()
  fireEvent.change(path, { target: { value: '~/店铺' } })
  fireEvent.click(submit)
  const alert = await dialog().findByRole('alert')
  expect(alert).toHaveTextContent(what)
  expect(alert).toHaveTextContent(action)
  expect(alert).not.toHaveTextContent('untranslated')
  expect(path).toHaveValue('~/店铺')
  fireEvent.change(path, { target: { value: '~/移动后的店铺' } })
  expect(dialog().queryByRole('alert')).toBeNull()
  expect(submit).toBeEnabled()
})

it('enforces the server path limit in UTF-8 bytes and rejects null characters', async () => {
  start()
  const { path, submit } = await openAdd()
  const change = (value: string) => fireEvent.change(path, { target: { value } })
  change('a\u0000b')
  expect(submit).toBeDisabled()
  change('中'.repeat(1366))
  expect(submit).toBeDisabled()
  expect(dialog().getByText(/4096/)).toBeVisible()
  change('/' + '中'.repeat(1365))
  expect(submit).toBeEnabled()
})

it.each([
  ['offline', '机器离线'],
  ['needs_upgrade', '需要升级'],
] as const)(
  'keeps projects readable but disables creation while %s, including inside an open dialog',
  async (status, hint) => {
    const live = start(status)
    await openPage('/machines/m1')
    expect(await screen.findByRole('link', { name: /商店/ })).toBeVisible()
    expect(add()).toBeDisabled()
    expect(add()).toHaveAccessibleDescription(expect.stringContaining(hint))
    act(() => live.at(-1)!.push({ type: 'machine', machine }))
    await waitFor(() => expect(add()).toBeEnabled())
    fireEvent.click(add())
    fireEvent.change(dialog().getByLabelText('目录路径'), { target: { value: '~/shop' } })
    const submit = dialog().getByRole('button', { name: '添加项目' })
    expect(submit).toBeEnabled()
    act(() => live.at(-1)!.push({ type: 'machine', machine: { ...machine, status } }))
    await waitFor(() => expect(submit).toBeDisabled())
    expect(dialog().getByText(hint, { exact: false })).toBeVisible()
    act(() => live.at(-1)!.push({ type: 'machine', machine }))
    await waitFor(() => expect(submit).toBeEnabled())
  },
)

it('renames and removes even while offline, requiring confirmation that explains what stays', async () => {
  start('offline')
  let current = shop
  let removed = 0
  server.use(
    http.get(detail, () =>
      removed ? failure('project_not_found', 404) : HttpResponse.json(current),
    ),
    http.get(list, () => HttpResponse.json({ items: removed ? [] : [current] })),
    http.patch(detail, async ({ request }) => {
      const body = (await request.json()) as { name: string }
      current = { ...current, name: body.name }
      return HttpResponse.json(current)
    }),
    http.delete(detail, () => {
      removed++
      return new HttpResponse(null, { status: 204 })
    }),
  )
  await openPage('/projects/p1')
  await screen.findByRole('heading', { name: shop.name })
  fireEvent.click(screen.getByRole('button', { name: '改名' }))
  fireEvent.change(dialog().getByRole('textbox'), { target: { value: ' 仓库 ' } })
  fireEvent.click(dialog().getByRole('button', { name: '保存' }))
  await screen.findByRole('heading', { name: '仓库' })
  expect(current.name).toBe('仓库')
  expect(screen.getByText(shop.path)).toBeVisible()
  const remove = screen.getByRole('button', { name: '移除' })
  fireEvent.click(remove)
  const confirm = screen.getByRole('dialog')
  for (const text of ['仓库', '会话和记录', '机器上的项目文件', shop.path])
    expect(confirm).toHaveTextContent(text)
  fireEvent.click(dialog().getByRole('button', { name: '取消' }))
  expect(removed).toBe(0)
  fireEvent.click(remove)
  fireEvent.click(dialog().getByRole('button', { name: '移除' }))
  await screen.findByText('还没有项目')
  expect(location.pathname).toBe('/machines/m1')
  expect(removed).toBe(1)
})

it('retains an exit to the machine list after 404 and blocks invalid ids before a request', async () => {
  start()
  let reads = 0
  server.use(
    http.get('*/api/projects/*', () => {
      reads++
      return failure('project_not_found', 404)
    }),
  )
  await openPage('/projects/abc%2Fpath')
  expect(await screen.findByRole('alert')).toHaveTextContent('中心找不到这个项目')
  expect(reads).toBe(0)
  expect(screen.getByRole('link', { name: '全部机器' })).toHaveAttribute('href', '/machines')
})

it('refreshes detail when another tab deletes a project, even with earlier data in the cache', async () => {
  start()
  await openPage('/projects/p1')
  await screen.findByRole('heading', { name: shop.name })
  server.use(http.get(detail, () => failure('project_not_found', 404)))
  fireEvent.focus(window)
  expect(await screen.findByRole('alert')).toHaveTextContent('中心找不到这个项目')
  expect(screen.queryByRole('button', { name: '改名' })).toBeNull()
  expect(screen.getByRole('link', { name: '全部机器' })).toBeVisible()
})

async function reconnect(live: ReturnType<typeof signedIn>) {
  act(() => live.at(-1)!.close())
  await waitFor(() => expect(live.at(1)?.readyState).toBe(1), { timeout: 4000 })
}

it('refreshes on focus and reconnect after another tab changes projects', async () => {
  const live = start()
  await openPage('/machines/m1')
  await screen.findByRole('link', { name: /商店/ })
  server.use(http.get(list, () => HttpResponse.json({ items: [{ ...shop, name: '已改名' }] })))
  fireEvent.focus(window)
  await screen.findByRole('link', { name: /已改名/ })
  server.use(http.get(list, () => HttpResponse.json({ items: [] })))
  await reconnect(live)
  await screen.findByText('还没有项目')
  expect(live.length).toBe(2)
  expect(screen.queryByRole('link', { name: /已改名/ })).toBeNull()
})

it.each(['focus', 'reconnect'])('replaces the slow initial list on %s', async (action) => {
  const live = start()
  const began = gate(),
    slow = gate()
  let reads = 0
  server.use(
    http.get(list, async () => {
      if (++reads === 1) {
        began.resume()
        await slow.wait
        return HttpResponse.json({ items: [] })
      }
      return HttpResponse.json({ items: [shop] })
    }),
  )
  await openPage('/machines/m1')
  await began.wait
  if (action === 'focus') fireEvent.focus(window)
  else await reconnect(live)
  try {
    await screen.findByRole('link', { name: /商店/ })
  } finally {
    slow.resume()
  }
})

it('refreshes a failed list without hiding machine details', async () => {
  start()
  server.use(http.get(list, () => HttpResponse.error()))
  await openPage('/machines/m1', 'en')
  expect(await screen.findByRole('alert')).toHaveTextContent(/server/i)
  expect(screen.getByRole('heading', { name: machine.name })).toBeVisible()
  server.use(http.get(list, () => HttpResponse.json({ items: [shop] })))
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByRole('link', { name: /商店/ })
})

it('does not navigate a new page when a delayed removal succeeds', async () => {
  start()
  const began = gate(),
    slow = gate()
  server.use(
    http.delete(detail, async () => {
      began.resume()
      await slow.wait
      return new HttpResponse(null, { status: 204 })
    }),
  )
  const request = vi.spyOn(api, 'request')
  await openPage('/projects/p1')
  const remove = await screen.findByRole('button', { name: '移除' })
  fireEvent.click(remove)
  fireEvent.click(dialog().getByRole('button', { name: '移除' }))
  await began.wait
  const index = request.mock.calls.findIndex(([method]) => method === 'DELETE')
  act(() => {
    history.pushState(null, '', '/machines')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await screen.findByText('还没有接入机器')
  await act(async () => {
    slow.resume()
    await request.mock.results[index]!.value
  })
  expect(location.pathname).toBe('/machines')
})

it('checks the refreshed list instead of offering to repeat an add with an unknown result', async () => {
  start()
  let attempts = 0
  server.use(
    http.get(list, () => HttpResponse.json({ items: attempts ? [shop] : [] })),
    http.post(list, () => {
      attempts++
      return HttpResponse.error()
    }),
  )
  const { path, submit } = await openAdd()
  await screen.findByText('还没有项目')
  fireEvent.change(path, { target: { value: shop.path } })
  fireEvent.click(submit)
  expect(await dialog().findByRole('alert')).toHaveTextContent('操作结果未知')
  expect(submit).toBeDisabled()
  fireEvent.click(dialog().getByRole('button', { name: '查看项目列表' }))
  await screen.findByRole('link', { name: /商店/ })
  expect(attempts).toBe(2)
})

it('preserves embedded newlines and never joins two directory names together', async () => {
  start()
  const { path, submit } = await openAdd()
  const directory = '/work/one\nother'
  let received
  server.use(
    http.post(list, async ({ request }) => {
      received = await request.json()
      return failure('dir_not_found')
    }),
  )
  fireEvent.change(path, { target: { value: directory } })
  expect((path as HTMLTextAreaElement).value).toBe(directory)
  fireEvent.click(submit)
  await dialog().findByRole('alert')
  expect(received).toEqual({ path: directory })
})

it('pauses directory checks during a lost web connection without losing the path', async () => {
  const live = start()
  const { path, submit } = await openAdd()
  fireEvent.change(path, { target: { value: '/work' } })
  expect(submit).toBeEnabled()
  act(() => live.at(-1)!.close())
  expect(submit).toBeDisabled()
  expect(screen.queryByText('在线')).toBeNull()
  expect(path).toHaveValue('/work')
  await waitFor(() => expect(live.at(1)?.readyState).toBe(1), { timeout: 4000 })
  await waitFor(() => expect(submit).toBeEnabled())
  expect(path).toHaveValue('/work')
})

it('keeps creation paused after reconnect until the machine snapshot catches up', async () => {
  const live = start()
  await openPage('/projects/p1')
  const create = await screen.findByRole('button', { name: '新建会话' })
  expect(create).toBeEnabled()
  const began = gate()
  const slow = gate()
  server.use(
    http.get('*/api/machines/m1', async () => {
      began.resume()
      await slow.wait
      return HttpResponse.json({ ...machine, status: 'offline' })
    }),
  )
  try {
    await reconnect(live)
    await began.wait
    expect(create).toBeDisabled()
    expect(screen.queryByText('在线')).toBeNull()
  } finally {
    slow.resume()
  }
  await screen.findByText('离线')
  expect(create).toBeDisabled()
  act(() => live.at(-1)!.push({ type: 'machine', machine }))
  await waitFor(() => expect(create).toBeEnabled())
})

it('keeps an uncertain directory check visible across machine refresh errors', async () => {
  start()
  const began = gate()
  const pending = gate()
  let calls = 0
  server.use(
    http.post(list, async () => {
      calls++
      began.resume()
      await pending.wait
      return HttpResponse.error()
    }),
  )
  const { path, submit } = await openAdd()
  fireEvent.change(path, { target: { value: '/work' } })
  fireEvent.click(submit)
  try {
    await began.wait
    server.use(http.get('*/api/machines/m1', () => HttpResponse.error()))
    fireEvent(window, new Event('visibilitychange'))
    await screen.findByText('暂时连不上中心')
    expect(path).toBeInTheDocument()
    expect(path).toHaveValue('/work')
    expect(submit).toBeDisabled()
  } finally {
    pending.resume()
  }
  expect(await dialog().findByRole('alert')).toHaveTextContent('操作结果未知')
  fireEvent.click(dialog().getByRole('button', { name: '查看项目列表' }))
  expect(add()).toBeDisabled()
  expect(screen.getByRole('button', { name: '改名' })).toBeDisabled()
  server.use(http.get('*/api/machines/m1', () => HttpResponse.json(machine)))
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await waitFor(() => expect(add()).toBeEnabled())
  expect(calls).toBe(2)
})
