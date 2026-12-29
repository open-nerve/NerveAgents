import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AgentStatus, CenterToWeb, Machine } from '@nerveagents/protocol'
import { http, HttpResponse } from 'msw'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { server } from '../../test/server.js'
import { AccountContext } from '../app/live.js'
import type { LiveSocket, LiveStatus } from './ws.js'
import {
  useMachines,
  useMachine,
  renameMachine,
  removeMachine,
  forgetMachine,
  codexStatus,
  needsEdgeUpgrade,
} from './machines.js'

const original: Machine = {
  id: 'work',
  name: 'work',
  status: 'offline',
  edgeVersion: '0.9.1',
  agents: [],
  os: null,
  lastSeenAt: null,
}
const next: Machine = { ...original, status: 'online', name: 'after' }
const another: Machine = { ...original, id: 'other', name: 'other' }

function setup(gcTime = 0) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime } } })
  const listeners = new Set<(push: CenterToWeb) => void>()
  const observers = new Set<() => void>()
  let status: LiveStatus = 'online'
  const live: LiveSocket = {
    start: () => () => {},
    subscribe: () => () => {},
    listen(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    getStatus: () => status,
    onStatus(fn) {
      observers.add(fn)
      return () => observers.delete(fn)
    },
  }
  const account = { live, signOut: vi.fn(), me: { serverVersion: '0.1.0', edgeVersion: '0.1.0' } }
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <AccountContext.Provider value={account}>{children}</AccountContext.Provider>
      </QueryClientProvider>
    )
  }
  function send(push: CenterToWeb) {
    act(() => {
      for (const fn of listeners) fn(push)
    })
  }
  function change(statusAfter: LiveStatus) {
    act(() => {
      status = statusAfter
      for (const fn of observers) fn()
      // Shell 在重新接通时使页面快照失效。
      if (status === 'online') void client.invalidateQueries()
    })
  }
  return { client, wrapper, listeners, observers, send, change }
}

function gate() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

describe('machine snapshots and pushes', () => {
  it('keeps all rows while applying changes, appends newly enrolled machines once and removes them', async () => {
    const { wrapper, listeners, observers, send } = setup()
    server.use(
      http.get('*/api/machines', () => HttpResponse.json({ items: [original] })),
      http.get('*/api/machines/work', () => HttpResponse.json(original)),
    )
    const { result, unmount } = renderHook(
      () => ({ all: useMachines(), detail: useMachine('work') }),
      { wrapper },
    )
    await waitFor(() => expect(result.current.all.data).toEqual([original]))
    await waitFor(() => expect(result.current.detail.data).toEqual(original))
    send({ type: 'machine', machine: another })
    send({ type: 'machine', machine: another })
    send({ type: 'machine', machine: next })
    send({ type: 'machine_removed', machineId: 'gone' })
    await waitFor(() => expect(result.current.all.data).toEqual([next, another]))
    await waitFor(() => expect(result.current.detail.data).toEqual(next))
    send({ type: 'machine_removed', machineId: original.id })
    await waitFor(() => expect(result.current.all.data).toEqual([another]))
    await waitFor(() =>
      expect(result.current.detail.error).toMatchObject({ code: 'machine_not_found', status: 404 }),
    )
    expect(result.current.detail.data).toBeUndefined()
    unmount()
    expect(listeners.size).toBe(0)
    expect(observers.size).toBe(0)
  })

  it.each(['push', 'not found', 'delete'])(
    'does not show a machine removed via %s if returning to the list fails',
    async (reason) => {
      const { wrapper, send, client } = setup(Infinity)
      server.use(
        http.get('*/api/machines', () => HttpResponse.json({ items: [original, another] })),
        http.get('*/api/machines/work', () =>
          reason === 'not found'
            ? HttpResponse.json({ error: { code: 'machine_not_found' } }, { status: 404 })
            : HttpResponse.json(original),
        ),
      )
      const list = renderHook(useMachines, { wrapper })
      await waitFor(() => expect(list.result.current.data).toEqual([original, another]))
      list.unmount()
      const detail = renderHook(() => useMachine('work'), { wrapper })
      if (reason !== 'not found') {
        await waitFor(() => expect(detail.result.current.data).toEqual(original))
        if (reason === 'push') send({ type: 'machine_removed', machineId: 'work' })
        else act(() => forgetMachine(client, 'work'))
      }
      await waitFor(() =>
        expect(detail.result.current.error).toMatchObject({ code: 'machine_not_found' }),
      )
      detail.unmount()
      server.use(http.get('*/api/machines', () => new HttpResponse(null, { status: 503 })))
      const back = renderHook(useMachines, { wrapper })
      await waitFor(() => expect(back.result.current.isError).toBe(true))
      expect(back.result.current.data).toEqual([another])
    },
  )

  it('clears an inactive detail on a removal push while only the list is visible', async () => {
    const { wrapper, send, client } = setup(Infinity)
    client.setQueryData(['machines', 'work'], original)
    server.use(http.get('*/api/machines', () => HttpResponse.json({ items: [original] })))
    const { result } = renderHook(useMachines, { wrapper })
    await waitFor(() => expect(result.current.data).toEqual([original]))
    send({ type: 'machine_removed', machineId: 'work' })
    expect(client.getQueryData(['machines', 'work'])).toBeNull()
  })

  it.each(['not found', 'delete'])(
    'merges a removal via %s into a pending list and prevents late detail writes',
    async (reason) => {
      const { wrapper, client } = setup()
      const slow = gate()
      const began = gate()
      const detailBegan = gate()
      server.use(
        http.get('*/api/machines', async () => {
          began.release()
          await slow.wait
          return HttpResponse.json({ items: [original, another] })
        }),
        http.get('*/api/machines/work', async () => {
          detailBegan.release()
          if (reason === 'not found')
            return HttpResponse.json({ error: { code: 'machine_not_found' } }, { status: 404 })
          await slow.wait
          return HttpResponse.json(original)
        }),
      )
      const list = renderHook(useMachines, { wrapper })
      await began.wait
      const detail = renderHook(() => useMachine('work'), { wrapper })
      await detailBegan.wait
      if (reason === 'delete') act(() => forgetMachine(client, 'work'))
      await waitFor(() =>
        expect(detail.result.current.error).toMatchObject({ code: 'machine_not_found' }),
      )
      slow.release()
      await waitFor(() => expect(list.result.current.data).toEqual([another]))
      expect(client.getQueryData(['machines', 'work'])).toBeNull()
    },
  )

  it('merges pushes into the first GET instead of dropping unseen rows or reverting new values', async () => {
    const { wrapper, send } = setup()
    const slow = gate()
    const began = gate()
    server.use(
      http.get('*/api/machines', async () => {
        began.release()
        await slow.wait
        return HttpResponse.json({ items: [original, another, { ...original, id: 'gone' }] })
      }),
    )
    const { result } = renderHook(useMachines, { wrapper })
    await began.wait
    send({ type: 'machine', machine: { ...next, name: 'earlier' } })
    send({ type: 'machine', machine: next })
    send({ type: 'machine_removed', machineId: 'gone' })
    const added = { ...next, id: 'new' }
    send({ type: 'machine', machine: added })
    slow.release()
    await waitFor(() => expect(result.current.data).toEqual([next, another, added]))
  })

  it.each(['machine', 'machine_removed'] as const)(
    'keeps a %s push ahead of a late first detail response',
    async (type) => {
      const { wrapper, send, client } = setup()
      const slow = gate()
      const began = gate()
      server.use(
        http.get('*/api/machines/work', async () => {
          began.release()
          await slow.wait
          return HttpResponse.json(original)
        }),
      )
      const { result } = renderHook(() => ({ ...useMachine('work') }), { wrapper })
      await began.wait
      send(type === 'machine' ? { type, machine: next } : { type, machineId: 'work' })
      slow.release()
      await waitFor(() => expect(client.isFetching()).toBe(0))
      if (type === 'machine') await waitFor(() => expect(result.current.data).toEqual(next))
      else
        await waitFor(() =>
          expect(result.current.error).toMatchObject({ code: 'machine_not_found' }),
        )
    },
  )

  it('refreshes both views on reconnect and clears a removed detail even after the push was missed', async () => {
    const { wrapper, change, client } = setup()
    server.use(
      http.get('*/api/machines', () => HttpResponse.json({ items: [original] })),
      http.get('*/api/machines/work', () => HttpResponse.json(original)),
    )
    const { result } = renderHook(() => ({ all: useMachines(), detail: useMachine('work') }), {
      wrapper,
    })
    await waitFor(() => expect(result.current.detail.data).toEqual(original))
    await waitFor(() => expect(result.current.all.data).toEqual([original]))
    change('reconnecting')
    server.use(
      http.get('*/api/machines', () => HttpResponse.json({ items: [another] })),
      http.get('*/api/machines/work', () =>
        HttpResponse.json({ error: { code: 'machine_not_found' } }, { status: 404 }),
      ),
    )
    change('online')
    await waitFor(() => expect(result.current.all.data).toEqual([another]))
    await waitFor(() =>
      expect(result.current.detail.error).toMatchObject({ code: 'machine_not_found' }),
    )
    expect(result.current.detail.data).toBeUndefined()
    // 移除之后刷新失败，不能重新显示旧机器。
    server.use(http.get('*/api/machines/work', () => new HttpResponse(null, { status: 503 })))
    await act(() => client.invalidateQueries({ queryKey: ['machines', 'work'] }))
    expect(result.current.detail.data).toBeUndefined()
    expect(client.getQueryData(['machines', 'work'])).toBeNull()
  })

  it('replaces an in-flight initial snapshot when the socket reconnects', async () => {
    const { wrapper, change } = setup()
    const slow = gate()
    const began = gate()
    server.use(
      http.get(
        '*/api/machines',
        async () => {
          began.release()
          await slow.wait
          return HttpResponse.json({ items: [original] })
        },
        { once: true },
      ),
      http.get('*/api/machines', () => HttpResponse.json({ items: [next] })),
    )
    const { result } = renderHook(useMachines, { wrapper })
    await began.wait
    change('reconnecting')
    change('online')
    slow.release()
    await waitFor(() => expect(result.current.data).toEqual([next]))
  })

  it('keeps subscriptions separate when switching ids and stops the old request', async () => {
    const { wrapper, send } = setup()
    const slow = gate()
    const began = gate()
    server.use(
      http.get('*/api/machines/work', async () => {
        began.release()
        await slow.wait
        return HttpResponse.json(original)
      }),
      http.get('*/api/machines/other', () => HttpResponse.json(another)),
    )
    const { result, rerender } = renderHook((id) => useMachine(id).data, {
      wrapper,
      initialProps: 'work',
    })
    await began.wait
    rerender('other')
    send({ type: 'machine_removed', machineId: 'work' })
    slow.release()
    await waitFor(() => expect(result.current).toEqual(another))
    send({ type: 'machine', machine: next })
    expect(result.current).toEqual(another)
  })

  it('posts no extra fields when renaming and accepts empty deletion responses', async () => {
    let body: unknown
    server.use(
      http.patch('*/api/machines/work', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json(next)
      }),
      http.delete('*/api/machines/work', () => new HttpResponse(null, { status: 204 })),
    )
    expect(await renameMachine('work', 'after')).toEqual(next)
    expect(body).toEqual({ name: 'after' })
    expect(await removeMachine('work')).toBeUndefined()
  })

  it('never sends an id as a path segment outside the machine endpoints', async () => {
    for (const id of ['..', '.', '/x', 'a/b', 'a?b', '']) {
      await expect(removeMachine(id)).rejects.toMatchObject({ code: 'machine_not_found' })
      await expect(renameMachine(id, 'n')).rejects.toMatchObject({ code: 'machine_not_found' })
    }
  })
})

describe('availability', () => {
  const agent: AgentStatus = {
    kind: 'codex',
    installed: true,
    signedIn: true,
    minVersion: '0.8.0',
    verifiedVersion: '0.10.0',
    version: '0.9.0',
  }
  it('follows protocol status and does not mistake unknown for missing', () => {
    expect(codexStatus(next)).toEqual({ agent: undefined, blocked: undefined, unverified: false })
    expect(
      codexStatus({ ...next, agents: [{ kind: 'codex', installed: true }] }).blocked,
    ).toBeUndefined()
    expect(codexStatus({ ...original, agents: [agent] }).blocked).toBe('machine_offline')
    expect(codexStatus({ ...next, status: 'needs_upgrade', agents: [agent] }).blocked).toBe(
      'machine_offline',
    )
    expect(codexStatus({ ...next, agents: [{ ...agent, installed: false }] }).blocked).toBe(
      'agent_not_installed',
    )
    expect(codexStatus({ ...next, agents: [{ ...agent, signedIn: false }] }).blocked).toBe(
      'agent_not_signed_in',
    )
    expect(codexStatus({ ...next, agents: [{ ...agent, version: '0.8.0-rc.1' }] }).blocked).toBe(
      'agent_version_too_old',
    )
    expect(codexStatus({ ...next, agents: [agent] }).unverified).toBe(false)
    const newer = { ...agent, version: '0.10.1' }
    expect(codexStatus({ ...next, agents: [newer] })).toEqual({
      agent: newer,
      blocked: undefined,
      unverified: true,
    })
  })
  it.each([
    ['0.9.0', '0.10.0', true],
    ['0.10.0', '0.9.0', false],
    ['0.1.0-dev.1', '0.1.0-dev.11', true],
    ['0.1.0-dev.9', '0.1.0-dev.10', true],
    ['0.1.0-dev.10', '0.1.0-dev.9', false],
    ['0.1.0-dev.10', '0.1.0-dev.a', true],
    ['0.1.0-dev', '0.1.0', true],
    ['0.1.0', '0.1.0+build', false],
    ['v1.0.0', '1.1.0', true],
    ['unknown', '1.0.0', false],
    ['0.9.0', 'unknown', false],
    [null, '0.2.0', false],
  ] as const)('compares edge %s with %s', (edgeVersion, available, want) => {
    expect(needsEdgeUpgrade({ ...next, edgeVersion }, available)).toBe(want)
  })
  it('requires the upgrade even with unknown package versions when protocols differ', () => {
    expect(
      needsEdgeUpgrade({ ...original, status: 'needs_upgrade', edgeVersion: null }, 'unknown'),
    ).toBe(true)
  })
})
