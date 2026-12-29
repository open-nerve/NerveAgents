import { StrictMode, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { http, HttpResponse } from 'msw'
import { expect, it, vi } from 'vitest'
import type { EnrollCode } from '@nerveagents/protocol'
import { server } from '../../test/server.js'
import { createI18n } from '../i18n/index.js'
import { AddMachineDialog, EnrollCodes } from './AddMachineDialog.js'

function Page({ show }: { show: boolean }) {
  const [open, setOpen] = useState(show)
  return (
    <>
      <EnrollCodes />
      {open && <AddMachineDialog onClose={() => setOpen(false)} />}
    </>
  )
}

function enroll(ttl = 600_000) {
  const code = crypto.randomUUID()
  const installCommand = 'install ' + code
  const id = crypto.randomUUID()
  const expiresAt = new Date(Date.now() + ttl).toISOString()
  const entry: EnrollCode = {
    id,
    createdAt: new Date(Date.now() + ttl - 600_000).toISOString(),
    expiresAt,
    status: 'unused',
  }
  const calls = { create: 0, revoke: 0, list: 0 }
  const rows = [entry]
  server.use(
    http.post('*/api/enroll-codes', () => {
      calls.create++
      return HttpResponse.json({ id, code, expiresAt, installCommand }, { status: 201 })
    }),
    http.get('*/api/enroll-codes', () => {
      calls.list++
      return HttpResponse.json({ items: rows })
    }),
    http.delete('*/api/enroll-codes/' + id, () => {
      calls.revoke++
      entry.status = 'revoked'
      return new HttpResponse(null, { status: 204 })
    }),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  async function open(show = true, lang: 'zh' | 'en' = 'zh') {
    const i18n = await createI18n(lang)
    render(
      <StrictMode>
        <I18nextProvider i18n={i18n}>
          <QueryClientProvider client={client}>
            <Page show={show} />
          </QueryClientProvider>
        </I18nextProvider>
      </StrictMode>,
    )
  }
  const visible = () => document.body.textContent?.includes(code)
  const cached = () =>
    [
      localStorage,
      sessionStorage,
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ].some((value) => JSON.stringify(value).includes(code))
  return { calls, client, rows, entry, open, visible, cached, installCommand }
}

// 轮询用可控时钟，不能靠 waitFor 的同一个定时器等第一次响应。
// 查询成功时界面可能完全不变，直接监听缓存更新。
async function firstList(client: QueryClient) {
  await act(async () => {
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        const query = client.getQueryState(['enroll-codes'])
        if (!query || query.status === 'pending') return
        unsubscribe()
        if (query.error) reject(query.error)
        else resolve()
      }
      const unsubscribe = client.getQueryCache().subscribe(check)
      check()
    })
  })
}

const button = (name: string) => screen.getByRole('button', { name })
const copyButton = () => screen.findByRole('button', { name: '复制安装命令' })
const openList = () => fireEvent.click(button('接入码管理'))
const countdown = () => vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })

it('creates exactly one command in StrictMode and never caches it or puts it in the list', async () => {
  const s = enroll()
  let copied = false
  vi.stubGlobal('navigator', {
    clipboard: {
      writeText: async (text: string) => {
        copied = text === s.installCommand
      },
    },
  })
  await s.open()
  const copy = await copyButton()
  expect(s.calls.create).toBe(1)
  expect(screen.getByLabelText('安装命令').textContent === s.installCommand).toBe(true)
  expect(s.cached()).toBe(false)
  fireEvent.click(copy)
  await screen.findByText('已复制')
  expect(copied).toBe(true)
  fireEvent.click(button('关闭'))
  openList()
  await screen.findByText('未使用')
  expect(s.visible()).toBe(false)
  expect(s.cached()).toBe(false)
  expect(s.calls.revoke).toBe(0)
})

it('counts down from the absolute expiry, removing the command and copy button on expiry', async () => {
  countdown()
  const s = enroll(7000)
  await s.open()
  await copyButton()
  expect(screen.getByRole('timer')).toHaveTextContent('00:07')
  await tick(2000)
  expect(screen.getByRole('timer')).toHaveTextContent('00:05')
  await tick(5000)
  expect(screen.queryByRole('button', { name: '复制安装命令' })).toBeNull()
  expect(s.visible()).toBe(false)
  expect(await screen.findByText('接入码已过期')).toBeVisible()
  expect(s.calls.create).toBe(1)
})

it('offers manual copy on clipboard failure without generating another code', async () => {
  const s = enroll()
  await s.open()
  fireEvent.click(await copyButton())
  await screen.findByText(/手动复制/)
  expect(s.visible()).toBe(true)
  expect(s.calls.create).toBe(1)
})

it('revokes explicitly in the dialog and hides the command', async () => {
  const s = enroll()
  await s.open()
  await copyButton()
  fireEvent.click(button('作废'))
  expect(s.calls.revoke).toBe(0)
  fireEvent.click(button('取消'))
  fireEvent.click(button('作废'))
  fireEvent.click(button('确认作废'))
  await screen.findByText('接入码已作废')
  expect(s.visible()).toBe(false)
  expect(s.calls.revoke).toBe(1)
  expect(s.cached()).toBe(false)
})

it('refreshes the machines after use and stops polling a spent code', async () => {
  countdown()
  const s = enroll()
  s.client.setQueryData(['machines'], [])
  await s.open()
  await copyButton()
  await firstList(s.client)
  s.entry.status = 'used'
  await tick(3000)
  await screen.findByText('机器已接入')
  expect(s.visible()).toBe(false)
  expect(s.client.getQueryState(['machines'])?.isInvalidated).toBe(true)
  const requests = s.calls.list
  await tick(9000)
  expect(s.calls.list).toBe(requests)
})

it('handles an interrupted creation without automatically issuing another code', async () => {
  const s = enroll()
  server.use(
    http.post('*/api/enroll-codes', () => {
      s.calls.create++
      return HttpResponse.error()
    }),
  )
  await s.open()
  expect(await screen.findByRole('alert')).toHaveTextContent('结果未知')
  expect(s.calls.create).toBe(1)
  expect(s.visible()).toBe(false)
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  fireEvent.click(button('关闭'))
  openList()
  await screen.findByText('未使用')
  expect(s.calls.create).toBe(1)
})

it('allows revoking only an active code from the last 24 hours', async () => {
  const s = enroll()
  for (const status of ['used', 'expired', 'revoked'] as const)
    s.rows.push({ ...s.entry, id: crypto.randomUUID(), status })
  await s.open(false)
  expect(s.calls.list).toBe(0)
  openList()
  await screen.findByText('未使用')
  for (const text of ['已过期', '已作废', '已使用']) expect(screen.getByText(text)).toBeVisible()
  fireEvent.click(button('作废'))
  fireEvent.click(button('确认作废'))
  await waitFor(() => expect(screen.getAllByText('已作废')).toHaveLength(2))
  expect(screen.queryByRole('button', { name: '作废' })).toBeNull()
  expect(s.calls.create).toBe(0)
  expect(s.calls.revoke).toBe(1)
})

it('lets the user recover from a listing error and see the empty list', async () => {
  const s = enroll()
  s.rows.length = 0
  server.use(http.get('*/api/enroll-codes', () => HttpResponse.error(), { once: true }))
  await s.open(false, 'en')
  fireEvent.click(button('Enrollment codes'))
  fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' }))
  await screen.findByText(/No codes/)
  expect(s.calls.create).toBe(0)
})

it('honors a concurrent redemption even if its list refresh is late', async () => {
  const s = enroll()
  server.use(
    http.delete('*/api/enroll-codes/:id', () =>
      HttpResponse.json({ error: { code: 'enroll_code_used' } }, { status: 409 }),
    ),
  )
  await s.open()
  await copyButton()
  fireEvent.click(button('作废'))
  fireEvent.click(button('确认作废'))
  await screen.findByText('机器已接入')
  expect(s.visible()).toBe(false)
})

it('stops refreshing the open list when the last unused code expires', async () => {
  countdown()
  const s = enroll(2000)
  await s.open(false)
  openList()
  await screen.findByText('未使用')
  await tick(2000)
  expect(screen.getByText('已过期')).toBeVisible()
  expect(screen.queryByRole('button', { name: '作废' })).toBeNull()
  await tick(15000)
  const requests = s.calls.list
  await tick(90000)
  expect(s.calls.list).toBe(requests)
})

it('removes the command as soon as the server reports revocation in another tab', async () => {
  countdown()
  const s = enroll()
  await s.open()
  await copyButton()
  await firstList(s.client)
  s.entry.status = 'revoked'
  await tick(3000)
  await screen.findByText('接入码已作废')
  expect(s.visible()).toBe(false)
  expect(screen.queryByRole('button', { name: '复制安装命令' })).toBeNull()
  expect(s.calls.revoke).toBe(0)
})

it('checks once at expiry and refreshes a machine added in the final second', async () => {
  countdown()
  const s = enroll(2000)
  s.client.setQueryData(['machines'], [])
  await s.open()
  await copyButton()
  await firstList(s.client)
  const requests = s.calls.list
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  server.use(
    http.get('*/api/enroll-codes', async () => {
      s.calls.list++
      await pending
      return HttpResponse.json({ items: s.rows })
    }),
  )
  await tick(1500)
  s.entry.status = 'used'
  await tick(500)
  try {
    expect(s.visible()).toBe(false)
    expect(screen.queryByRole('button', { name: '复制安装命令' })).toBeNull()
    expect(screen.queryByText('接入码已过期')).toBeNull()
  } finally {
    finish()
  }
  await screen.findByText('机器已接入')
  expect(s.client.getQueryState(['machines'])?.isInvalidated).toBe(true)
  await tick(30000)
  expect(s.calls.list).toBe(requests + 1)
})

it('checks an open list when its last code is used just before expiry', async () => {
  countdown()
  const s = enroll(2000)
  await s.open(false)
  openList()
  await screen.findByText('未使用')
  const requests = s.calls.list
  await tick(1500)
  s.entry.status = 'used'
  await tick(500)
  await screen.findByText('已使用')
  await tick(30000)
  expect(s.calls.list).toBe(requests + 1)
})

it('allows checking again after a failed final check without restoring the expired command', async () => {
  countdown()
  const s = enroll(2000)
  await s.open()
  await copyButton()
  await firstList(s.client)
  server.use(http.get('*/api/enroll-codes', () => HttpResponse.error(), { once: true }))
  await tick(2000)
  const error = await screen.findByRole('alert')
  expect(s.visible()).toBe(false)
  s.entry.status = 'used'
  fireEvent.click(within(error).getByRole('button', { name: '重试' }))
  await screen.findByText('机器已接入')
  expect(s.calls.create).toBe(1)
})
