import { act, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it } from 'vitest'
import type { Machine } from '@nerveagents/protocol'
import { signedIn, openPage } from '../../test/browser.js'
import { server } from '../../test/server.js'
import { remember } from '../app/preferences.js'

const box: Machine = {
  name: 'Studio',
  id: 'm1',
  status: 'online',
  os: { hostname: 'linux', platform: 'linux', arch: 'arm64' },
  edgeVersion: '0.1.0',
  lastSeenAt: null,
  agents: [
    { kind: 'codex', installed: true, signedIn: true, version: '2.0.0', verifiedVersion: '1.9.0' },
  ],
}

function ready() {
  const live = signedIn()
  remember('scope', '1')
  return live
}

it('offers a machine from an empty list and opens the dialog with an ephemeral command', async () => {
  ready()
  const code = crypto.randomUUID()
  let created = 0
  const expiresAt = new Date(Date.now() + 600000).toISOString()
  server.use(
    http.get('*/api/machines', () => HttpResponse.json({ items: [] })),
    http.post('*/api/enroll-codes', () => {
      created++
      return HttpResponse.json({
        id: 'c',
        code,
        expiresAt,
        installCommand: 'install --code=' + code,
      })
    }),
    http.get('*/api/enroll-codes', () =>
      HttpResponse.json({
        items: [{ id: 'c', status: 'unused', createdAt: new Date().toISOString(), expiresAt }],
      }),
    ),
  )
  await openPage()
  await screen.findByText('还没有接入机器')
  fireEvent.click(screen.getByRole('button', { name: '添加机器' }))
  await screen.findByRole('dialog')
  await screen.findByLabelText('安装命令')
  expect(created).toBe(1)
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  expect(document.body.textContent?.includes(code)).toBe(false)
})

it('shows versions, login status and upgrades, receives pushes and keeps offline machines navigable', async () => {
  const live = ready()
  server.use(http.get('*/api/machines', () => HttpResponse.json({ items: [box] })))
  await openPage()
  const link = await screen.findByRole('link', { name: /Studio/ })
  expect(link.getAttribute('href')).toBe('/machines/m1')
  for (const text of ['在线', '已登录', '2.0.0', '0.1.0', '此版本尚未验证'])
    expect(screen.getByText(text, { exact: false })).toBeVisible()
  act(() =>
    live
      .at(-1)!
      .push({ type: 'machine', machine: { ...box, status: 'offline', edgeVersion: '0.0.9' } }),
  )
  await screen.findByText('离线')
  expect(screen.getByRole('link', { name: /Studio/ })).toHaveAttribute('href', '/machines/m1')
  expect(screen.queryByText('nerveagents-edge upgrade')).toBeNull()
  act(() => live.at(-1)!.push({ type: 'machine', machine: { ...box, status: 'needs_upgrade' } }))
  await screen.findByText('需要升级')
  expect(screen.getByText('nerveagents-edge upgrade')).toBeVisible()
  act(() => live.at(-1)!.push({ type: 'machine_removed', machineId: box.id }))
  await screen.findByText('还没有接入机器')
})

it('renames a machine and waits for explicit confirmation before removing its data', async () => {
  ready()
  let row = box,
    deleted = 0
  server.use(
    http.get('*/api/machines/m1', () => HttpResponse.json(row)),
    http.patch('*/api/machines/m1', async ({ request }) => {
      row = { ...row, name: ((await request.json()) as { name: string }).name }
      return HttpResponse.json(row)
    }),
    http.delete('*/api/machines/m1', () => {
      deleted++
      return new HttpResponse(null, { status: 204 })
    }),
    http.get('*/api/machines', () => HttpResponse.json({ items: [] })),
  )
  await openPage('/machines/m1')
  await screen.findByRole('heading', { name: 'Studio' })
  fireEvent.click(screen.getByRole('button', { name: '改名' }))
  const dialog = within(screen.getByRole('dialog'))
  fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Lab' } })
  fireEvent.click(dialog.getByRole('button', { name: '保存' }))
  await screen.findByRole('heading', { name: 'Lab' })
  const remove = screen.getByRole('button', { name: '移除' })
  fireEvent.click(remove)
  expect(screen.getByRole('dialog')).toHaveTextContent('项目、会话和记录')
  expect(screen.getByRole('dialog')).toHaveTextContent('机器上的文件')
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(deleted).toBe(0)
  fireEvent.click(remove)
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }))
  await waitFor(() => expect(location.pathname).toBe('/machines'))
  expect(deleted).toBe(1)
})

it('recovers a failed list and shows missing CLI and login information in English', async () => {
  ready()
  let read = 0
  server.use(
    http.get('*/api/machines', () => {
      if (++read <= 2) return HttpResponse.error()
      return HttpResponse.json({
        items: [
          { ...box, agents: [{ kind: 'codex', installed: false }] },
          {
            ...box,
            id: 'm2',
            name: 'Box',
            agents: [{ kind: 'codex', installed: true, signedIn: false }],
          },
        ],
      })
    }),
  )
  await openPage('/machines', 'en')
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(read).toBe(2)
  fireEvent.click(retry)
  await screen.findByText('Not installed')
  expect(read).toBe(3)
  expect(screen.getByText('Signed out')).toBeVisible()
})

it('stays on the next machine when an earlier removal finishes after navigation', async () => {
  ready()
  const other = { ...box, id: 'm2', name: 'Lab' }
  let release!: () => void
  const removal = new Promise<void>((resolve) => {
    release = resolve
  })
  let started = false
  server.use(
    http.get('*/api/machines/m1', () => HttpResponse.json(box)),
    http.get('*/api/machines/m2', () => HttpResponse.json(other)),
    http.delete('*/api/machines/m1', async () => {
      started = true
      await removal
      return new HttpResponse(null, { status: 204 })
    }),
    http.get('*/api/machines', () => HttpResponse.json({ items: [other] })),
  )
  await openPage('/machines/m1')
  fireEvent.click(await screen.findByRole('button', { name: '移除' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '移除' }))
  await waitFor(() => expect(started).toBe(true))
  history.pushState({}, '', '/machines/m2')
  fireEvent(window, new PopStateEvent('popstate'))
  await screen.findByRole('heading', { name: 'Lab' })
  await act(async () => {
    release()
    await removal
  })
  expect(location.pathname).toBe('/machines/m2')
  expect(screen.getByRole('heading', { name: 'Lab' })).toBeVisible()
})

it('explains offline state, rejects blank or too long names and allows a failed edit to be retried', async () => {
  const live = ready()
  let edits = 0
  server.use(
    http.get('*/api/machines/m1', () => HttpResponse.json({ ...box, status: 'offline' })),
    http.patch('*/api/machines/m1', () => {
      edits++
      return HttpResponse.error()
    }),
  )
  await openPage('/machines/m1')
  await screen.findByText(/这台机器已离线/)
  expect(screen.getByText('linux · arm64')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '改名' }))
  const dialog = within(screen.getByRole('dialog'))
  const save = dialog.getByRole('button', { name: '保存' })
  for (const name of ['   ', '机'.repeat(201), 'test\u0007']) {
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: name } })
    expect(save).toBeDisabled()
  }
  expect(edits).toBe(0)
  fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'New' } })
  fireEvent.click(save)
  await dialog.findByRole('alert')
  expect(edits).toBe(1)
  expect(save).toBeEnabled()
  expect(dialog.getByRole('textbox')).toHaveValue('New')
  fireEvent.click(dialog.getByRole('button', { name: '取消' }))
  act(() => live.at(-1)!.push({ type: 'machine_removed', machineId: 'm1' }))
  await screen.findByRole('alert')
  expect(screen.queryByRole('heading', { name: 'Studio' })).toBeNull()
  expect(screen.getByRole('link', { name: '全部机器' })).toBeVisible()
})

it('keeps the machine link but drops stale online status if refresh fails', async () => {
  ready()
  server.use(http.get('*/api/machines', () => HttpResponse.json({ items: [box] })))
  await openPage()
  await screen.findByText('在线')
  server.use(http.get('*/api/machines', () => HttpResponse.error()))
  fireEvent(window, new Event('visibilitychange'))
  await screen.findByText('暂时连不上中心')
  expect(screen.queryByText('在线')).toBeNull()
  expect(screen.getByRole('link', { name: /Studio/ })).toHaveAttribute('href', '/machines/m1')
})
