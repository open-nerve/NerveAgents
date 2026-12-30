import { onlineManager } from '@tanstack/react-query'
import { api } from '../api/client.js'
import { preference } from './preferences.js'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it, vi } from 'vitest'
import { me, openPage, signedIn, sockets, unauthorized } from '../../test/browser.js'
import { server } from '../../test/server.js'

it.each([
  ['zh', '登录'],
  ['en', 'Sign in'],
] as const)('redirects to login and shows the login heading in %s', async (lng, text) => {
  server.use(http.get('*/api/me', unauthorized))
  await openPage('/machines', lng)
  expect(await screen.findByRole('heading', { name: text })).toBeInTheDocument()
  expect(location.pathname).toBe('/login')
})

it('keeps a subpath for login, return and the socket, and remembers the scope notice', async () => {
  const connections = sockets()
  let online = false
  const secret = crypto.randomUUID()
  let matched = false
  server.use(
    http.get('*/lab/api/me', () => (online ? HttpResponse.json(me) : unauthorized())),
    http.post('*/lab/api/login', async ({ request }) => {
      matched = ((await request.json()) as { password: string }).password === secret
      online = true
      return HttpResponse.json(me)
    }),
  )
  const first = await openPage('/machines', 'zh', '/lab/')
  const field = await screen.findByLabelText('密码')
  expect(location.pathname).toBe('/lab/login')
  fireEvent.change(field, { target: { value: secret } })
  fireEvent.click(screen.getByRole('button', { name: '登录' }))
  await screen.findByRole('dialog', { name: '使用范围' })
  expect(matched).toBe(true)
  expect(location.pathname).toBe('/lab/machines')
  await waitFor(() =>
    expect(connections.at(-1)?.url).toBe('ws://' + location.host + '/lab/api/ws?view=2'),
  )
  fireEvent.click(screen.getByRole('button', { name: '我知道了' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(JSON.stringify(localStorage).includes(secret)).toBe(false)
  first.unmount()
  await openPage('/machines', 'zh', '/lab/')
  await screen.findByRole('heading', { name: '机器' })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('can acknowledge the scope even with local storage disabled', async () => {
  signedIn()
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException()
  })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException()
  })
  await openPage()
  fireEvent.click(await screen.findByRole('button', { name: '我知道了' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('shows an actionable error when checking login fails and lets the user retry', async () => {
  signedIn()
  server.use(http.get('*/api/me', () => HttpResponse.json({}, { status: 503 }), { once: true }))
  await openPage()
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  expect(await screen.findByRole('heading', { name: '机器' })).toBeInTheDocument()
})

it('rechecks the shared cookie after a second tab logs in, and ends a truly expired login', async () => {
  const connections = signedIn()
  await openPage()
  fireEvent.click(await screen.findByRole('button', { name: '我知道了' }))
  await waitFor(() => expect(connections.at(-1)?.readyState).toBe(1))
  act(() => connections.at(-1)?.close(4401))
  expect(await screen.findByText('连接中断，正在重连')).toBeInTheDocument()
  await waitFor(() => expect(connections.length).toBeGreaterThan(1), { timeout: 4000 })
  await waitFor(() => expect(screen.queryByText('连接中断，正在重连')).toBeNull())
  expect(location.pathname).toBe('/machines')
  server.use(http.get('*/api/me', unauthorized))
  act(() => connections.at(-1)?.close(4401))
  await waitFor(() => expect(location.pathname).toBe('/login'), { timeout: 4000 })
})

it('does not wait forever for the browser to report it is online', async () => {
  onlineManager.setOnline(false)
  try {
    server.use(http.get('*/api/me', () => HttpResponse.error()))
    await openPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时连不上中心')
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()
  } finally {
    onlineManager.setOnline(true)
  }
})

it('checks the current cookie on a stale 401 and does not repeat the action', async () => {
  signedIn()
  let checking = 0
  let writes = 0
  server.use(
    http.get('*/api/me', () => {
      checking++
      return HttpResponse.json(me)
    }),
    http.post('*/api/enroll-codes', () => {
      writes++
      return unauthorized()
    }),
  )
  await openPage()
  fireEvent.click(await screen.findByRole('button', { name: '我知道了' }))
  await act(async () => {
    await expect(api.request('POST', '/enroll-codes')).rejects.toMatchObject({ status: 401 })
  })
  await waitFor(() => expect(checking).toBe(2))
  expect(writes).toBe(1)
  expect(location.pathname).toBe('/machines')
  server.use(http.get('*/api/me', unauthorized))
  await act(async () => {
    await expect(api.request('POST', '/enroll-codes')).rejects.toMatchObject({ status: 401 })
  })
  await waitFor(() => expect(location.pathname).toBe('/login'))
})

it('applies the language immediately on the login page and remembers it by deployment', async () => {
  server.use(http.get('*/api/me', unauthorized))
  const { i18n } = await openPage('/login', 'zh', '/lab/')
  fireEvent.click(await screen.findByRole('button', { name: '切换为英文' }))
  await screen.findByRole('heading', { name: 'Sign in' })
  expect(i18n.language).toBe('en')
  expect(document.documentElement.lang).toBe('en')
  expect(preference('language')).toBe('en')
  document.querySelector('base')?.remove()
  expect(preference('language')).toBeNull()
})
