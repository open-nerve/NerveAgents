import type {
  CommandState,
  Session,
  Turn,
  CenterToWeb,
  TimelineRecord,
} from '@nerveagents/protocol'
import { renderHook, waitFor, act } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { it, expect, vi } from 'vitest'
import { server } from '../../test/server.js'
import { useActions } from './useActions.js'
import type { LiveSocket, LiveStatus } from '../api/ws.js'

const turn: Turn = {
  id: 't',
  index: 1,
  status: 'running',
  startedAt: new Date().toISOString(),
  endedAt: null,
}
const session: Session = {
  id: 's',
  projectId: 'p',
  agent: 'codex',
  title: null,
  chosenOptions: { mode: 'ask' },
  options: null,
  currentTurn: null,
  createdAt: turn.startedAt,
  updatedAt: turn.startedAt,
}
const prompt = '*/api/sessions/s/prompt'
const option = '*/api/sessions/s/options'
const answer = '*/api/sessions/s/approvals/:id/answer'
function delay() {
  let resume!: () => void
  const promise = new Promise<void>((r) => {
    resume = r
  })
  return { promise, resume }
}
function start(initial: Session = session) {
  const listeners = new Set<(event: CenterToWeb) => void>()
  const observers = new Set<() => void>()
  let connection: LiveStatus = 'online'
  const status = (next: LiveStatus) =>
    act(() => {
      connection = next
      for (const observe of observers) observe()
    })
  const socket: LiveSocket = {
    start: () => () => {},
    subscribe: () => () => {},
    getStatus: () => connection,
    onStatus(fn) {
      observers.add(fn)
      return () => observers.delete(fn)
    },
    listen(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const refresh = vi.fn(async () => {})
  const applyOptions = vi.fn<(updated: Session) => boolean>(() => true)
  const initialProps: { current: Session; online: boolean; records?: TimelineRecord[] } = {
    current: initial,
    online: true,
  }
  const hook = renderHook(
    ({ current, online, records }) =>
      useActions({
        socket,
        session: current,
        online,
        records: records ?? [],
        refresh,
        applyOptions,
      }),
    { initialProps },
  )
  const command = (
    status: CommandState['status'],
    id = 'c',
    kind: CommandState['kind'] = 'prompt',
  ) =>
    act(() => {
      for (const fn of listeners)
        fn({ type: 'command', command: { id, kind, status, sessionId: session.id } })
    })
  const draft = (s: string) => act(() => hook.result.current.setDraft(s))
  const send = () => act(() => hook.result.current.send())
  return { ...hook, refresh, applyOptions, command, draft, send, status }
}
it('holds sending until options are applied and includes an idempotency key in both operations', async () => {
  const gate = delay(),
    keys: string[] = []
  const changed = { ...session, chosenOptions: { mode: 'read' } }
  let body: unknown
  server.use(
    http.post(option, async ({ request }) => {
      keys.push(request.headers.get('Idempotency-Key') ?? '')
      await gate.promise
      return HttpResponse.json(changed)
    }),
    http.post(prompt, async ({ request }) => {
      body = await request.json()
      keys.push(request.headers.get('Idempotency-Key') ?? '')
      return HttpResponse.json({ turnId: 't', commandId: 'c' })
    }),
  )
  const h = start()
  h.draft('hello')
  act(() => h.result.current.choose('mode', 'read'))
  h.send()
  h.send()
  await waitFor(() => expect(keys).toHaveLength(1))
  expect(h.result.current.changing).toBe('mode')
  expect(h.result.current.sending).toBe(true)
  gate.resume()
  await waitFor(() => expect(keys).toHaveLength(2))
  expect(h.applyOptions).toHaveBeenCalledWith(changed)
  expect(body).toEqual({ text: 'hello', expectedOptions: changed.chosenOptions })
  expect(keys.every(Boolean)).toBe(true)
  expect(keys[0]).not.toBe(keys[1])
  await waitFor(() => expect(h.result.current.draft).toBe(''))
})
it('preserves the draft if the pending option fails, even on a send click', async () => {
  const gate = delay()
  let count = 0
  server.use(
    http.post(option, async () => {
      await gate.promise
      return HttpResponse.json(
        { error: { code: 'option_invalid', option: 'model' } },
        { status: 409 },
      )
    }),
    http.post(prompt, () => {
      count++
      return HttpResponse.error()
    }),
  )
  const h = start()
  h.draft('stay')
  act(() => h.result.current.choose('model', 'x'))
  h.send()
  gate.resume()
  await waitFor(() => expect(h.result.current.error?.code).toBe('option_invalid'))
  expect(h.result.current.error?.option).toBe('model')
  expect(h.result.current.draft).toBe('stay')
  expect(h.result.current.sending).toBe(false)
  expect(h.refresh).toHaveBeenCalled()
  expect(count).toBe(0)
})
it('tracks only commands initiated here, matching an early status and retrying only undelivered prompts', async () => {
  const posted: string[] = []
  const h = start()
  server.use(
    http.post(prompt, async ({ request }) => {
      posted.push(((await request.json()) as { text: string }).text)
      if (posted.length === 1) h.command('unknown')
      return HttpResponse.json({ turnId: 't', commandId: posted.length === 1 ? 'c' : 'again' })
    }),
  )
  h.command('undelivered', 'another')
  expect(h.result.current.failures).toEqual([])
  h.draft('original')
  h.send()
  await waitFor(() => expect(h.result.current.failures[0]?.status).toBe('unknown'))
  expect(h.result.current.failures[0]?.retry).toBeUndefined()
  h.command('undelivered')
  await waitFor(() => expect(h.result.current.failures[0]?.retry).toBeDefined())
  h.draft('different')
  act(() => h.result.current.failures[0]!.retry!())
  await waitFor(() => expect(posted).toEqual(['original', 'original']))
  expect(h.result.current.draft).toBe('different')
  h.command('done', 'again')
  await waitFor(() => expect(h.result.current.failures).toEqual([]))
})
it('waits for the previous prompt result even if its turn has already ended', async () => {
  const posted: unknown[] = []
  server.use(
    http.post(prompt, async ({ request }) => {
      posted.push(await request.json())
      return HttpResponse.json({ turnId: 't', commandId: 'c' })
    }),
  )
  const h = start()
  h.draft('first')
  h.send()
  await waitFor(() => expect(h.result.current.draft).toBe(''))
  h.rerender({ current: { ...session, currentTurn: turn }, online: true })
  h.rerender({ current: session, online: true })
  h.draft('next')
  h.send()
  expect(h.result.current.sending).toBe(true)
  expect(posted).toEqual([{ text: 'first', expectedOptions: session.chosenOptions }])
  h.rerender({
    current: { ...session, chosenOptions: { ...session.chosenOptions, model: 'other' } },
    online: true,
  })
  h.command('done')
  await waitFor(() => expect(posted).toHaveLength(2))
  expect(posted[1]).toEqual({ text: 'next', expectedOptions: session.chosenOptions })
})
it('refreshes after a competing prompt without erasing the losing draft', async () => {
  const h = start()
  let count = 0
  server.use(
    http.post(prompt, () => {
      count++
      return HttpResponse.json({ error: { code: 'turn_in_progress' } }, { status: 409 })
    }),
  )
  h.draft('save')
  h.send()
  await waitFor(() => expect(h.result.current.error?.code).toBe('turn_in_progress'))
  expect(h.result.current.draft).toBe('save')
  expect(count).toBe(1)
  expect(h.refresh).toHaveBeenCalled()
})
it('escapes approval ids, waits for the command and handles a competing answer', async () => {
  const h = start({ ...session, currentTurn: turn })
  let calls = 0
  const ids: string[] = []
  server.use(
    http.post(answer, ({ request }) => {
      ids.push(new URL(request.url).pathname)
      if (!calls++) return HttpResponse.json({ commandId: 'a' })
      return HttpResponse.json({ error: { code: 'approval_not_pending' } }, { status: 409 })
    }),
  )
  act(() => {
    h.result.current.answer('a/b?', 'yes')
    h.result.current.answer('a/b?', 'yes')
  })
  await waitFor(() => expect(calls).toBe(1))
  expect(ids[0]).toContain('/a%2Fb%3F/answer')
  expect(h.result.current.waiting.has('a/b?')).toBe(true)
  h.command('done', 'a', 'answer_approval')
  await waitFor(() => expect(h.result.current.waiting.size).toBe(0))
  act(() => h.result.current.answer('other', 'no'))
  await waitFor(() => expect(h.result.current.error).toBeDefined())
  expect(h.refresh).toHaveBeenCalled()
})
it('cancels once per attempt and ignores delayed nonterminal reports', async () => {
  const h = start({ ...session, currentTurn: turn })
  let calls = 0
  server.use(
    http.post('*/api/sessions/s/cancel', ({ request }) => {
      if (request.headers.has('Idempotency-Key')) calls++
      return HttpResponse.json({ commandId: 'x' })
    }),
  )
  act(() => {
    h.result.current.cancel()
    h.result.current.cancel()
  })
  await waitFor(() => expect(calls).toBe(1))
  h.command('done', 'x', 'cancel')
  h.command('unknown', 'x', 'cancel')
  await waitFor(() => expect(h.result.current.cancelling).toBe(false))
  expect(h.result.current.failures).toEqual([])
})
it('does not wait forever when the prompt HTTP reply crosses a websocket reconnect', async () => {
  const gate = delay()
  let calls = 0
  server.use(
    http.post(prompt, async () => {
      const index = ++calls
      if (index === 1) await gate.promise
      return HttpResponse.json({ commandId: 'c' + index, turnId: 't' + index })
    }),
  )
  const h = start()
  h.draft('first')
  h.send()
  await waitFor(() => expect(calls).toBe(1))
  h.status('reconnecting')
  // 中心已完成命令，但这段连接上没有人能收到 command.done。
  h.status('online')
  gate.resume()
  await waitFor(() => expect(h.result.current.sending).toBe(false))
  expect(h.refresh).toHaveBeenCalled()
  expect(h.result.current.draft).toBe('')
  h.draft('next')
  h.send()
  await waitFor(() => expect(calls).toBe(2))
})
it.each(['conflict', 'mismatch', 'reconnect', 'different mode after model change'] as const)(
  'keeps the queued message for review after %s when changing options',
  async (reason) => {
    const gate = delay()
    const h = start()
    let posts = 0
    server.use(
      http.post(option, async () => {
        await gate.promise
        return HttpResponse.json({
          ...session,
          chosenOptions:
            reason === 'conflict' || reason === 'reconnect'
              ? { mode: 'read' }
              : { mode: 'other', model: 'large' },
        })
      }),
      http.post(prompt, () => {
        posts++
        return HttpResponse.json({ commandId: 'c', turnId: 't' })
      }),
    )
    h.draft('must stay here')
    act(() =>
      reason === 'different mode after model change'
        ? h.result.current.choose('model', 'large')
        : h.result.current.choose('mode', 'read'),
    )
    h.send()
    if (reason === 'conflict') h.applyOptions.mockReturnValue(false)
    if (reason === 'reconnect') {
      h.status('reconnecting')
      h.status('online')
    }
    gate.resume()
    await waitFor(() => expect(h.result.current.sending).toBe(false))
    expect(posts).toBe(0)
    expect(h.result.current.draft).toBe('must stay here')
    expect(h.result.current.error?.code).toBe('option_invalid')
    expect(h.result.current.error?.option).toBe('mode')
    if (reason === 'reconnect') expect(h.applyOptions).not.toHaveBeenCalled()
  },
)
it('keeps an interrupted wait local, and rechecks permissions while waiting for a first prompt', async () => {
  let posts = 0
  server.use(
    http.post(prompt, () => {
      posts++
      return HttpResponse.json({ commandId: 'c', turnId: 't' })
    }),
  )
  const h = start()
  h.draft('first')
  h.send()
  await waitFor(() => expect(h.result.current.draft).toBe(''))
  h.draft('next')
  h.send()
  h.rerender({ current: { ...session, chosenOptions: { mode: 'other' } }, online: true })
  h.command('done')
  await waitFor(() => expect(h.result.current.sending).toBe(false))
  expect(posts).toBe(1)
  expect(h.result.current.error?.code).toBe('option_invalid')
  expect(h.result.current.draft).toBe('next')
})
it('does not abandon the first prompt gate when unknown becomes sent before the final result', async () => {
  const h = start()
  let posts = 0
  server.use(http.post(prompt, () => HttpResponse.json({ turnId: 't', commandId: 'c' + ++posts })))
  h.draft('first')
  h.send()
  await waitFor(() => expect(h.result.current.draft).toBe(''))
  h.command('unknown', 'c1')
  expect(h.result.current.failures[0]?.status).toBe('unknown')
  h.command('sent', 'c1')
  expect(h.result.current.failures).toEqual([])
  h.draft('next')
  h.send()
  expect(h.result.current.sending).toBe(true)
  await act(async () => {})
  expect(posts).toBe(1)
  h.command('done', 'c1')
  await waitFor(() => expect(posts).toBe(2))
})
it('does not automatically resume an unsent draft when a machine returns during a change', async () => {
  const h = start()
  const gate = delay()
  let posts = 0
  server.use(
    http.post(option, async () => {
      await gate.promise
      return HttpResponse.json({ ...session, chosenOptions: { mode: 'read' } })
    }),
    http.post(prompt, () => {
      posts++
      return HttpResponse.json({ commandId: 'c', turnId: 't' })
    }),
  )
  act(() => h.result.current.choose('mode', 'read'))
  h.draft('hold')
  h.send()
  h.rerender({ current: session, online: false })
  h.rerender({ current: session, online: true })
  gate.resume()
  await waitFor(() => expect(h.result.current.sending).toBe(false))
  expect(posts).toBe(0)
  expect(h.result.current.draft).toBe('hold')
  expect(h.result.current.error).toBeDefined()
})
it('does not lose undelivered text on a rejected retry, nor erase a separately typed copy', async () => {
  const h = start()
  let calls = 0
  server.use(
    http.post(prompt, () => {
      calls++
      if (calls === 2)
        return HttpResponse.json({ error: { code: 'machine_offline' } }, { status: 409 })
      return HttpResponse.json({ commandId: 'c' + calls, turnId: 't' })
    }),
  )
  h.draft('original')
  h.send()
  await waitFor(() => expect(h.result.current.draft).toBe(''))
  h.command('undelivered', 'c1')
  h.draft('original')
  const retry = h.result.current.failures[0]!.retry!
  act(() => {
    retry()
    retry()
  })
  await waitFor(() => expect(h.result.current.error?.code).toBe('machine_offline'))
  expect(calls).toBe(2)
  expect(h.result.current.failures[0]?.retry).toBeDefined()
  act(() => h.result.current.failures[0]!.retry!())
  await waitFor(() => expect(h.result.current.sending).toBe(false))
  expect(calls).toBe(3)
  expect(h.result.current.draft).toBe('original')
  expect(h.result.current.failures).toEqual([])
})
it('does not offer to resend after a retry gets no response', async () => {
  const h = start()
  let calls = 0
  server.use(
    http.post(prompt, () =>
      calls++ === 0 ? HttpResponse.json({ commandId: 'c', turnId: 't' }) : HttpResponse.error(),
    ),
  )
  h.draft('original')
  h.send()
  await waitFor(() => expect(h.result.current.draft).toBe(''))
  h.command('undelivered')
  act(() => h.result.current.failures[0]!.retry!())
  await waitFor(() => expect(h.result.current.sending).toBe(false))
  expect(h.result.current.failures).toHaveLength(1)
  const [uncertain] = h.result.current.failures
  expect(uncertain).toMatchObject({ status: 'unknown', text: 'original' })
  expect(uncertain?.retry).toBeUndefined()
  expect(calls).toBe(3)
})
it('does not release a more recent cancel when an earlier command finally finishes', async () => {
  const h = start({ ...session, currentTurn: turn })
  let calls = 0
  server.use(
    http.post('*/api/sessions/s/cancel', () => HttpResponse.json({ commandId: 'c' + ++calls })),
  )
  act(() => h.result.current.cancel())
  await waitFor(() => expect(calls).toBe(1))
  h.status('reconnecting')
  h.status('online')
  h.rerender({
    current: { ...session, currentTurn: { ...turn, id: 't2', index: 2 } },
    online: true,
  })
  act(() => h.result.current.cancel())
  await waitFor(() => expect(calls).toBe(2))
  h.command('done', 'c1', 'cancel')
  expect(h.result.current.cancelling).toBe(true)
  h.command('done', 'c2', 'cancel')
  await waitFor(() => expect(h.result.current.cancelling).toBe(false))
})
it('links to the original approval instead of blindly resending, until another tab answers it', async () => {
  const active = { ...session, currentTurn: turn }
  const row: TimelineRecord = {
    kind: 'approval',
    id: 1,
    turnId: turn.id,
    at: turn.startedAt,
    body: {
      approvalId: 'a',
      title: 'approval',
      toolKind: 'run',
      detail: {},
      options: [{ kind: 'allow_once', optionId: 'yes', label: 'Yes' }],
      state: { status: 'pending' },
    },
  }
  const h = start(active)
  h.rerender({ current: active, online: true, records: [row] })
  let calls = 0
  server.use(
    http.post(answer, () => {
      calls++
      return HttpResponse.json({ commandId: 'a1' })
    }),
  )
  act(() => h.result.current.answer('a', 'yes'))
  await waitFor(() => expect(calls).toBe(1))
  h.command('undelivered', 'a1', 'answer_approval')
  await waitFor(() => expect(h.result.current.failures[0]?.status).toBe('undelivered'))
  expect(h.result.current.failures[0]?.retry).toBeUndefined()
  expect(h.result.current.failures[0]?.approval?.id).toBe(row.id)
  h.rerender({
    current: active,
    online: true,
    records: [{ ...row, body: { ...row.body, state: { status: 'answered', optionId: 'yes' } } }],
  })
  expect(h.result.current.failures).toEqual([])
  expect(h.result.current.waiting.size).toBe(0)
  expect(calls).toBe(1)
})
it('stops retrying with the old login if the page unmounts during the request', async () => {
  const h = start()
  const gate = delay()
  let stale: Request | undefined
  server.use(
    http.post(prompt, async ({ request }) => {
      stale = request
      await gate.promise
      return HttpResponse.error()
    }),
  )
  h.draft('do not replay')
  h.send()
  await waitFor(() => expect(stale).toBeDefined())
  h.unmount()
  gate.resume()
  expect(stale!.signal.aborted).toBe(true)
})

it('prefers a terminal command over both sent and unknown if all preceded HTTP', async () => {
  const h = start()
  server.use(
    http.post(prompt, () => {
      h.command('pending')
      h.command('sent')
      h.command('unknown')
      h.command('sent')
      h.command('undelivered')
      h.command('unknown')
      return HttpResponse.json({ turnId: 't', commandId: 'c' })
    }),
  )
  h.draft('first')
  h.send()
  await waitFor(() => expect(h.result.current.draft).toBe(''))
  expect(h.result.current.failures[0]?.status).toBe('undelivered')
})
it('posts the choices seen by the sender and keeps the draft after a server-side mode conflict', async () => {
  const h = start()
  let body: unknown
  server.use(
    http.post(prompt, async ({ request }) => {
      body = await request.json()
      return HttpResponse.json(
        { error: { code: 'option_invalid', option: 'mode' } },
        { status: 409 },
      )
    }),
  )
  h.draft('not sent')
  h.send()
  await waitFor(() => expect(h.result.current.error?.option).toBe('mode'))
  expect(body).toEqual({ text: 'not sent', expectedOptions: session.chosenOptions })
  expect(h.result.current.draft).toBe('not sent')
  expect(h.refresh).toHaveBeenCalled()
})
it.each(['model', 'effort'] as const)(
  'keeps a queued draft if another page changed the requested %s before the response',
  async (field) => {
    const h = start()
    let posts = 0
    server.use(
      http.post(option, () =>
        HttpResponse.json({
          ...session,
          chosenOptions: { ...session.chosenOptions, [field]: 'different' },
        }),
      ),
      http.post(prompt, () => {
        posts++
        return HttpResponse.json({ turnId: 't', commandId: 'c' })
      }),
    )
    h.draft('still here')
    act(() => h.result.current.choose(field, 'chosen'))
    h.send()
    await waitFor(() => expect(h.result.current.sending).toBe(false))
    expect(posts).toBe(0)
    expect(h.result.current.draft).toBe('still here')
    expect(h.result.current.error?.option).toBe(field)
    expect(h.applyOptions).toHaveBeenCalled()
  },
)

it('keeps the original turn and key when a delayed cancel is retried after another turn starts', async () => {
  const h = start({ ...session, currentTurn: turn })
  const bodies: string[] = [],
    keys: string[] = []
  const first = delay()
  server.use(
    http.post('*/api/sessions/s/cancel', async ({ request }) => {
      bodies.push(await request.text())
      keys.push(request.headers.get('Idempotency-Key') ?? '')
      if (bodies.length === 1) {
        await first.promise
        return HttpResponse.error()
      }
      return HttpResponse.json({ error: { code: 'no_turn_in_progress' } }, { status: 409 })
    }),
  )
  act(() => h.result.current.cancel())
  await waitFor(() => expect(bodies).toHaveLength(1))
  h.rerender({
    current: { ...session, currentTurn: { ...turn, id: 'next', index: 2 } },
    online: true,
  })
  first.resume()
  await waitFor(() => expect(h.result.current.error?.code).toBe('no_turn_in_progress'))
  const original = JSON.stringify({ expectedTurnId: turn.id })
  expect(bodies).toEqual([original, original])
  expect(keys[0]).toBeTruthy()
  expect(keys[0]).toBe(keys[1])
  expect(h.refresh).toHaveBeenCalled()
  expect(h.result.current.cancelling).toBe(false)
})

it('uses the choices visible at each manual resend even after a conflict', async () => {
  const h = start({ ...session, chosenOptions: { mode: 'full' } })
  const bodies: unknown[] = []
  server.use(
    http.post(prompt, async ({ request }) => {
      bodies.push(await request.json())
      if (bodies.length === 2)
        return HttpResponse.json(
          { error: { code: 'option_invalid', option: 'mode' } },
          { status: 422 },
        )
      return HttpResponse.json({ commandId: 'c' + bodies.length, turnId: 't' })
    }),
  )
  h.draft('original')
  h.send()
  await waitFor(() => expect(h.result.current.draft).toBe(''))
  h.command('undelivered', 'c1')
  h.rerender({ current: session, online: true })
  act(() => h.result.current.failures[0]!.retry!())
  await waitFor(() => expect(h.result.current.error?.option).toBe('mode'))
  expect(bodies[1]).toEqual({ text: 'original', expectedOptions: session.chosenOptions })
  const chosenOptions = { mode: 'read', model: 'small' }
  h.rerender({ current: { ...session, chosenOptions }, online: true })
  act(() => h.result.current.failures[0]!.retry!())
  await waitFor(() => expect(h.result.current.failures).toEqual([]))
  expect(bodies[2]).toEqual({ text: 'original', expectedOptions: chosenOptions })
})

it.each(['model', 'effort'] as const)(
  'keeps a queued draft if permission at send differs from the %s reply',
  async (field) => {
    const h = start()
    const gate = delay()
    let posts = 0
    server.use(
      http.post(option, async () => {
        await gate.promise
        return HttpResponse.json({
          ...session,
          chosenOptions: { ...session.chosenOptions, [field]: 'chosen' },
        })
      }),
      http.post(prompt, () => {
        posts++
        return HttpResponse.json({ turnId: 't', commandId: 'c' })
      }),
    )
    h.draft('still here')
    act(() => h.result.current.choose(field, 'chosen'))
    h.rerender({ current: { ...session, chosenOptions: { mode: 'read' } }, online: true })
    h.send()
    h.rerender({ current: session, online: true })
    gate.resume()
    await waitFor(() => expect(h.result.current.sending).toBe(false))
    expect(posts).toBe(0)
    expect(h.result.current.draft).toBe('still here')
    expect(h.result.current.error?.option).toBe('mode')
  },
)

it('retires uncertain cancellation and approval after history catches up on reconnect', async () => {
  const current = { ...session, currentTurn: turn }
  const row: TimelineRecord = {
    kind: 'approval',
    id: 1,
    turnId: turn.id,
    at: turn.startedAt,
    body: {
      approvalId: 'a',
      title: 'approval',
      toolKind: 'run',
      detail: {},
      options: [{ kind: 'reject_once', optionId: 'no', label: 'No' }],
      state: { status: 'pending' },
    },
  }
  const h = start(current)
  h.rerender({ current, online: true, records: [row] })
  server.use(
    http.post(answer, () => HttpResponse.json({ commandId: 'a' })),
    http.post('*/api/sessions/s/cancel', () => HttpResponse.json({ commandId: 'c' })),
  )
  act(() => h.result.current.answer('a', 'no'))
  act(() => h.result.current.cancel())
  h.command('unknown', 'a', 'answer_approval')
  h.command('unknown', 'c', 'cancel')
  await waitFor(() => expect(h.result.current.failures).toHaveLength(2))
  h.status('reconnecting')
  h.status('online')
  h.rerender({
    current,
    online: true,
    records: [{ ...row, body: { ...row.body, state: { status: 'answered', optionId: 'no' } } }],
  })
  expect(h.result.current.failures.map((row) => row.id)).toEqual(['c'])
  h.rerender({ current: session, online: true })
  expect(h.result.current.failures).toEqual([])
  h.command('unknown', 'c', 'cancel')
  expect(h.result.current.failures).toEqual([])
})

it('retains unconfirmed prompt text locally without offering to resend or overwriting a new draft', async () => {
  const gate = delay()
  let posts = 0
  server.use(
    http.post(prompt, async () => {
      posts++
      await gate.promise
      return HttpResponse.error()
    }),
  )
  const h = start()
  h.draft('first')
  h.send()
  await waitFor(() => expect(posts).toBe(1))
  gate.resume()
  await waitFor(() => expect(h.result.current.sending).toBe(false))
  expect(posts).toBe(2)
  expect(h.result.current.draft).toBe('')
  h.draft('next')
  const [unconfirmed] = h.result.current.failures
  expect(unconfirmed).toMatchObject({ status: 'unknown', action: 'prompt', text: 'first' })
  expect(unconfirmed?.retry).toBeUndefined()
  h.send()
  await waitFor(() => expect(h.result.current.failures).toHaveLength(2))
  act(() => unconfirmed!.dismiss!())
  expect(h.result.current.failures.map((entry) => entry.text)).toEqual(['next'])
  expect(posts).toBe(4)
})

it('keeps a queued message when an option update withdraws a different chosen value', async () => {
  const h = start()
  let posts = 0
  server.use(
    http.post(option, () =>
      HttpResponse.json({
        ...session,
        chosenOptions: { model: 'new', mode: 'ask', effort: 'medium' },
        options: {
          model: { current: 'new', choices: [{ value: 'new', label: 'New' }] },
          mode: { current: 'ask', choices: [{ value: 'ask', label: 'Ask' }] },
          effort: { current: 'medium', choices: [{ value: 'low', label: 'Low' }] },
        },
      }),
    ),
    http.post(prompt, () => {
      posts++
      return HttpResponse.json({ commandId: 'c', turnId: 't' })
    }),
  )
  h.draft('do not start')
  act(() => h.result.current.choose('model', 'new'))
  h.send()
  await waitFor(() => expect(h.result.current.sending).toBe(false))
  expect(posts).toBe(0)
  expect(h.result.current.draft).toBe('do not start')
  expect(h.result.current.error?.option).toBe('effort')
})

it('keeps a pending command identifiable until the machine confirms the outcome', async () => {
  const h = start()
  server.use(http.post(prompt, () => HttpResponse.json({ turnId: 't', commandId: 'p' })))
  h.draft('verify this prompt')
  h.send()
  await waitFor(() => expect(h.result.current.sending).toBe(false))
  h.command('unknown', 'p')
  const [pending] = h.result.current.failures
  expect(pending?.text).toBe('verify this prompt')
  expect(pending?.retry).toBeUndefined()
  h.command('done', 'p')
  expect(h.result.current.failures).toHaveLength(0)
})

it('keeps a confirmed answer locked across reconnects, but allows reviewing an unconfirmed one', async () => {
  const active = { ...session, currentTurn: turn }
  const rows: TimelineRecord[] = ['a', 'b'].map((id, index) => ({
    kind: 'approval',
    turnId: turn.id,
    id: index + 1,
    at: turn.startedAt,
    body: {
      approvalId: id,
      title: 'review',
      toolKind: 'read',
      detail: {},
      options: [{ kind: 'allow_once', optionId: 'yes', label: 'Yes' }],
      state: { status: 'pending' },
    },
  }))
  const h = start(active)
  h.rerender({ current: active, online: true, records: rows })
  const sent: string[] = []
  server.use(
    http.post(answer, ({ params }) => {
      sent.push(String(params.id))
      return HttpResponse.json({ commandId: 'cmd-' + sent.length })
    }),
  )
  act(() => {
    h.result.current.answer('a', 'yes')
    h.result.current.answer('b', 'yes')
  })
  await waitFor(() => expect(sent).toHaveLength(2))
  h.command('done', 'cmd-1', 'answer_approval')
  h.status('reconnecting')
  h.status('online')
  h.rerender({ current: active, online: true, records: rows })
  expect([...h.result.current.waiting]).toEqual(['a'])
  act(() => {
    h.result.current.answer('a', 'yes')
    h.result.current.answer('b', 'yes')
  })
  await waitFor(() => expect(sent).toEqual(['a', 'b', 'b']))
  h.rerender({
    current: active,
    online: true,
    records: rows.map((row) =>
      row.kind === 'approval' && row.body.approvalId === 'a'
        ? { ...row, body: { ...row.body, state: { status: 'answered', optionId: 'yes' } } }
        : row,
    ),
  })
  expect([...h.result.current.waiting]).toEqual(['b'])
  h.command('done', 'cmd-3', 'answer_approval')
  h.rerender({ current: session, online: true, records: rows })
  expect(h.result.current.waiting.size).toBe(0)
})
