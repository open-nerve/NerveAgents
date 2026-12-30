import { QueryClient } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it, vi } from 'vitest'
import type { ChangePasswordRequest, ErrorCode } from '@nerveagents/protocol'
import { me, openPage, signedIn, unauthorized } from '../../test/browser.js'
import { server } from '../../test/server.js'
import { preference, remember } from '../app/preferences.js'
import { preferredLanguage } from '../i18n/index.js'
import { api } from '../api/client.js'

const ok = () => new HttpResponse(null, { status: 204 })
const failure = (code: ErrorCode, status: number) =>
  HttpResponse.json({ error: { code, message: 'untranslated' } }, { status })
function delay() {
  let release!: () => void
  const promise = new Promise<void>((r) => {
    release = r
  })
  return { promise, release }
}

async function settings() {
  const connections = signedIn()
  remember('scope', '1')
  await openPage('/settings')
  await screen.findByRole('heading', { name: '设置' })
  await waitFor(() => expect(connections.at(-1)?.readyState).toBe(1))
  return connections
}

const button = (name: string) => screen.getByRole('button', { name })
const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label)
const current = () => field('当前密码')
const next = () => field('新密码')
const confirm = () => field('确认新密码')
const submit = () => button('修改密码')
const logout = () => button('退出登录')
function fill() {
  const currentPassword = ' ' + crypto.randomUUID()
  const newPassword = crypto.randomUUID() + ' '
  fireEvent.change(current(), { target: { value: currentPassword } })
  fireEvent.change(next(), { target: { value: newPassword } })
  fireEvent.change(confirm(), { target: { value: newPassword } })
  return { currentPassword, newPassword }
}

it('shows both versions, keeps the deployment prefix and remembers either language', async () => {
  signedIn()
  server.use(
    http.get('*/lab/api/me', () =>
      HttpResponse.json({ serverVersion: '0.1.1', edgeVersion: '0.1.2' }),
    ),
  )
  await openPage('/machines', 'zh', '/lab/')
  fireEvent.click(await screen.findByRole('button', { name: '我知道了' }))
  fireEvent.click(screen.getByRole('link', { name: '设置' }))
  await screen.findByRole('heading', { name: '设置' })
  expect(location.pathname).toBe('/lab/settings')
  expect(screen.getByRole('link', { name: '设置' })).toHaveAttribute('aria-current', 'page')
  expect(screen.getByText('0.1.1')).toBeVisible()
  expect(screen.getByText('0.1.2')).toBeVisible()
  fireEvent.change(screen.getByRole('combobox', { name: '界面语言' }), { target: { value: 'en' } })
  await screen.findByRole('heading', { name: 'Settings' })
  expect(document.documentElement.lang).toBe('en')
  expect(preferredLanguage()).toBe('en')
  expect(screen.getByRole('combobox', { name: 'Language' })).toHaveValue('en')
  expect(button('Sign out')).toBeVisible()
  fireEvent.click(button('Switch to Chinese'))
  await screen.findByRole('heading', { name: '设置' })
  expect(document.documentElement.lang).toBe('zh')
  expect(preference('language')).toBe('zh')
  document.querySelector('base')?.remove()
  expect(preference('language')).toBeNull()
})

it('keeps all inputs private, posts only the two exact values and keeps the current login', async () => {
  const connections = await settings()
  const gate = delay()
  const values = fill()
  let matched = false
  let writes = 0
  const saved = vi.spyOn(Storage.prototype, 'setItem')
  const write = vi.spyOn(QueryClient.prototype, 'setQueryData')
  for (const input of [current(), next(), confirm()]) expect(input.type).toBe('password')
  expect(current().autocomplete).toBe('current-password')
  expect(next().autocomplete).toBe('new-password')
  server.use(
    http.post('*/api/password', async ({ request }) => {
      writes++
      const body = (await request.json()) as ChangePasswordRequest
      matched =
        body.currentPassword === values.currentPassword &&
        body.newPassword === values.newPassword &&
        Object.keys(body).length === 2 &&
        !request.headers.has('Idempotency-Key') &&
        !new URL(request.url).search
      await gate.promise
      return ok()
    }),
  )
  const form = current().form!
  fireEvent.submit(form)
  fireEvent.submit(form)
  await waitFor(() => expect(writes).toBe(1))
  expect(logout()).toBeDisabled()
  for (const input of [current(), next(), confirm()]) {
    expect(input.value.length).toBe(0)
    expect(input.disabled).toBe(true)
  }
  gate.release()
  await screen.findByText(/密码已修改/)
  expect(writes).toBe(1)
  expect(matched).toBe(true)
  expect(saved.mock.calls.length).toBe(0)
  expect(write.mock.calls.length).toBe(0)
  expect(connections.at(-1)?.readyState).toBe(1)
  expect(location.pathname).toBe('/settings')
  expect(submit()).toBeEnabled()
  expect(logout()).toBeEnabled()
})

it('requires a matching confirmation before sending', async () => {
  await settings()
  let writes = 0
  server.use(
    http.post('*/api/password', () => {
      writes++
      return ok()
    }),
  )
  fill()
  fireEvent.change(confirm(), { target: { value: crypto.randomUUID() } })
  fireEvent.click(submit())
  expect(await screen.findByRole('alert')).toHaveTextContent('两次输入的新密码不一致')
  expect(writes).toBe(0)
  expect(submit()).toBeEnabled()
})

it.each([
  ['password_incorrect', 403, '密码不正确'],
  ['password_too_weak', 422, '新密码不符合要求'],
  ['rate_limited', 429, '请求'],
  ['internal', 500, '暂时无法完成请求'],
] as const)(
  'shows the supplied error code %s and never retries an ordinary write',
  async (code, status, copy) => {
    await settings()
    let writes = 0
    server.use(
      http.post('*/api/password', () => {
        writes++
        return failure(code, status)
      }),
    )
    fill()
    fireEvent.click(submit())
    expect(await screen.findByRole('alert')).toHaveTextContent(copy)
    expect(writes).toBe(1)
    expect(submit()).toBeEnabled()
    expect(current().value.length + next().value.length + confirm().value.length).toBe(0)
  },
)

it.each(['lost', 'timeout', 'malformed'])(
  'prompts the user to verify uncertain password changes (%s)',
  async (problem) => {
    await settings()
    let writes = 0
    server.use(
      http.post('*/api/password', () => {
        writes++
        if (problem === 'lost') return HttpResponse.error()
        if (problem === 'timeout') return failure('command_result_unknown', 504)
        return HttpResponse.json({})
      }),
    )
    fill()
    fireEvent.click(submit())
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('新密码可能已经生效')
    expect(alert).toHaveTextContent('新密码登录')
    expect(alert.textContent?.includes('修改失败')).toBe(false)
    expect(writes).toBe(1)
    expect(current().value.length + next().value.length + confirm().value.length).toBe(0)
  },
)

it('preserves pending account changes across navigation without caching input', async () => {
  await settings()
  const delayed = delay()
  let writes = 0
  server.use(
    http.post('*/api/password', async () => {
      writes++
      await delayed.promise
      return ok()
    }),
  )
  fill()
  fireEvent.click(submit())
  await waitFor(() => expect(writes).toBe(1))
  fireEvent.click(screen.getByRole('link', { name: 'NerveAgents' }))
  await screen.findByRole('heading', { name: '机器' })
  fireEvent.click(screen.getByRole('link', { name: '设置' }))
  await screen.findByRole('heading', { name: '设置' })
  expect(logout()).toBeDisabled()
  expect(current().disabled).toBe(true)
  delayed.release()
  await screen.findByText(/密码已修改/)
  expect(writes).toBe(1)
})

it('keeps the page open when logout fails and clears all business data and the live connection after success', async () => {
  const connections = await settings()
  const clear = vi.spyOn(QueryClient.prototype, 'clear')
  let writes = 0
  let empty = false
  server.use(
    http.post('*/api/logout', async ({ request }) => {
      writes++
      empty = !(await request.text()) && !request.headers.has('Idempotency-Key')
      return writes === 1 ? failure('internal', 500) : ok()
    }),
  )
  fireEvent.click(logout())
  await screen.findByRole('alert')
  expect(location.pathname).toBe('/settings')
  expect(connections.at(-1)?.readyState).toBe(1)
  expect(clear).not.toHaveBeenCalled()
  expect(writes).toBe(1)
  fireEvent.click(logout())
  await screen.findByRole('heading', { name: '登录' })
  expect(writes).toBe(2)
  expect(empty).toBe(true)
  expect(location.pathname).toBe('/login')
  expect(connections.at(-1)?.readyState).toBe(3)
  expect(clear).toHaveBeenCalled()
  expect(preference('scope')).toBe('1')
})

it.each(['expired', 'current', 'offline'])(
  'checks the cookie after an uncertain logout (%s)',
  async (status) => {
    const connections = await settings()
    let reads = 0,
      writes = 0
    server.use(
      http.post('*/api/logout', () => {
        writes++
        return HttpResponse.error()
      }),
      http.get('*/api/me', () => {
        reads++
        return status === 'expired'
          ? unauthorized()
          : status === 'current'
            ? HttpResponse.json(me)
            : HttpResponse.error()
      }),
    )
    fireEvent.click(logout())
    if (status === 'expired') {
      await screen.findByRole('heading', { name: '登录' })
      expect(connections.at(-1)?.readyState).toBe(3)
    } else {
      expect(await screen.findByRole('alert')).toHaveTextContent('退出')
      expect(connections.at(-1)?.readyState).toBe(1)
    }
    expect(reads).toBe(1)
    expect(writes).toBe(1)
  },
)

it('isolates a fresh login from late cache writes and late logout responses', async () => {
  const connections = await settings()
  const reset = vi.spyOn(QueryClient.prototype, 'clear')
  const delayed = delay()
  server.use(
    http.get('*/api/me', unauthorized),
    http.post('*/api/login', () => HttpResponse.json(me)),
    http.get('*/api/enroll-codes', unauthorized),
    http.get('*/api/machines', () => HttpResponse.error()),
  )
  // 模拟答复已经读完、取消信号来不及阻止回调的情形。
  const logoutRequest = vi.spyOn(api, 'request').mockImplementationOnce(() => delayed.promise)
  fireEvent.click(logout())
  expect(logoutRequest.mock.calls.length).toBe(1)
  logoutRequest.mockRestore()
  await act(async () => {
    await api.request('GET', '/enroll-codes').catch(() => {})
  })
  await screen.findByRole('heading', { name: '登录' })
  const stale = reset.mock.contexts[0]
  if (!(stale instanceof QueryClient)) throw new Error('the previous cache was not cleared')
  fireEvent.change(field('密码'), { target: { value: crypto.randomUUID() } })
  fireEvent.click(button('登录'))
  await screen.findByRole('heading', { name: '设置' })
  stale.setQueryData(['machines'], [{ id: 'stale', name: 'Stale', agents: [], status: 'offline' }])
  fireEvent.click(screen.getByRole('link', { name: 'NerveAgents' }))
  await screen.findByRole('alert')
  expect(screen.queryByText('Stale')).toBeNull()
  // 查询缓存先变更，路由要在下一次渲染才跳转。先核对同步发生的写入。
  const update = vi.spyOn(QueryClient.prototype, 'setQueryData')
  await act(async () => {
    delayed.release()
    await delayed.promise
  })
  expect(update.mock.calls.length).toBe(0)
  expect(reset.mock.calls.length).toBe(1)
  expect(location.pathname).toBe('/machines')
  expect(connections.at(-1)?.readyState).toBe(1)
})

it.each(['logout', 'password', 'check'])(
  'aborts pending %s requests before the next login',
  async (kind) => {
    await settings()
    const gate = delay()
    let signal: AbortSignal | undefined
    const hold = async ({ request }: { request: Request }) => {
      signal = request.signal
      await gate.promise
      return ok()
    }
    server.use(
      http.post('*/api/logout', kind === 'check' ? () => HttpResponse.error() : hold),
      http.post('*/api/password', hold),
      http.get('*/api/me', kind === 'check' ? hold : unauthorized),
      http.get('*/api/enroll-codes', unauthorized),
    )
    try {
      if (kind === 'password') {
        fill()
        fireEvent.click(submit())
      } else fireEvent.click(logout())
      await waitFor(() => expect(signal?.aborted).toBe(false))
      server.use(http.get('*/api/me', unauthorized))
      await act(async () => {
        await api.request('GET', '/enroll-codes').catch(() => {})
      })
      await screen.findByRole('heading', { name: '登录' })
      expect(signal?.aborted).toBe(true)
    } finally {
      gate.release()
    }
  },
)

it('uses the new center and package versions on reconnect without resetting the socket', async () => {
  const connections = await settings()
  server.use(
    http.get('*/api/me', () => HttpResponse.json({ serverVersion: '0.2.0', edgeVersion: '0.2.1' })),
    http.get('*/api/machines', () =>
      HttpResponse.json({
        items: [
          {
            id: 'm1',
            name: 'Box',
            status: 'online',
            edgeVersion: me.edgeVersion,
            agents: [],
            os: null,
            lastSeenAt: null,
          },
        ],
      }),
    ),
  )
  act(() => connections.at(-1)!.close())
  await waitFor(() => expect(connections[1]?.readyState).toBe(1), { timeout: 4000 })
  expect(screen.getByText('0.2.0')).toBeVisible()
  expect(screen.getByText('0.2.1')).toBeVisible()
  fireEvent.click(screen.getByRole('link', { name: 'NerveAgents' }))
  await screen.findByText('可升级至 0.2.1')
  expect(screen.queryByText('nerveagents-edge upgrade')).toBeNull()
  expect(connections).toHaveLength(2)
})
