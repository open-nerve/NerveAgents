import type {
  ApprovalTimelineRecord,
  CenterToWeb,
  LivePush,
  RecordPage,
  Session,
  TimelineRecord,
  Turn,
} from '@nerveagents/protocol'
import { act, renderHook, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { StrictMode, type ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { server } from '../../test/server.js'
import { AccountContext } from '../app/live.js'
import type { LiveSocket, LiveStatus } from '../api/ws.js'
import { useSession } from './useSession.js'

const at = '2026-12-01T12:00:00.000Z'
const turn: Turn = { id: 'turn', index: 1, status: 'running', startedAt: at, endedAt: null }
const session: Session = {
  id: 's',
  projectId: 'p',
  title: null,
  agent: 'codex',
  createdAt: at,
  updatedAt: at,
  options: null,
  chosenOptions: {},
  currentTurn: turn,
}
const message = (id: number): TimelineRecord => ({
  kind: 'user_message',
  id,
  turnId: 'turn',
  at,
  body: { text: 'hello' },
})
const reply = (id: number): TimelineRecord => ({
  id,
  at,
  turnId: 'turn',
  kind: 'agent_message',
  messageId: 'm' + id,
  body: { text: 'response' },
})
const approval = (
  id: number,
  status: 'pending' | 'expired' | 'answered' = 'pending',
): ApprovalTimelineRecord => ({
  id,
  at,
  turnId: 'turn',
  kind: 'approval',
  body: {
    title: 'Review',
    detail: {},
    options: [],
    state: { status },
    toolKind: 'run',
    approvalId: 'a' + id,
  },
})
const end: TimelineRecord = {
  id: 99,
  at,
  turnId: 'turn',
  kind: 'turn_end',
  body: { reason: 'interrupted' },
}
const delta: LivePush = {
  type: 'live',
  sessionId: 's',
  turnId: 'turn',
  event: { kind: 'message_delta', messageId: 'm', offset: 0, text: 'half' },
}
const activity: LivePush = {
  ...delta,
  event: {
    kind: 'activity',
    toolCallId: 'tool',
    toolKind: 'run',
    title: 'check',
    status: 'in_progress',
  },
}
const page = (records: TimelineRecord[] = [], hasMore = false): RecordPage => ({ records, hasMore })
const gate = () => {
  let release!: () => void
  const hold = new Promise<void>((done) => {
    release = done
  })
  return { hold, release }
}

type Read = (
  search: string,
  request: Request,
) => RecordPage | Response | Promise<RecordPage | Response>

function open(read: Read, onSubscribe = false, id = 's') {
  const requests: string[] = []
  const subscriptions: string[] = []
  const listeners = new Set<(event: CenterToWeb) => void>()
  const observers = new Set<() => void>()
  const send = (event: CenterToWeb) => {
    for (const fn of listeners) fn(event)
  }
  let status: LiveStatus = 'online'
  const socket: LiveSocket = {
    start: () => () => {},
    onStatus(fn) {
      observers.add(fn)
      return () => observers.delete(fn)
    },
    getStatus: () => status,
    subscribe(id) {
      subscriptions.push(id)
      if (onSubscribe) send({ type: 'subscribed', session: { ...session, id } })
      return () => subscriptions.push('-' + id)
    },
    listen(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const account = {
    live: socket,
    me: { edgeVersion: '0.1.0', serverVersion: '0.1.0' },
    signOut: vi.fn(),
  }
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <StrictMode>
        <AccountContext.Provider value={account}>{children}</AccountContext.Provider>
      </StrictMode>
    )
  }
  server.use(
    http.get('*/api/sessions/:id/records', async ({ request }) => {
      const { pathname, search } = new URL(request.url)
      requests.push(pathname + search)
      const result = await read(search, request)
      return result instanceof Response ? result : HttpResponse.json(result)
    }),
  )
  const { result, rerender, unmount } = renderHook((sessionId: string) => useSession(sessionId), {
    wrapper,
    initialProps: id,
  })
  return {
    result,
    requests,
    subscriptions,
    listeners,
    observers,
    rerender,
    unmount,
    get view() {
      return result.current
    },
    get ids() {
      return result.current.records.map((row) => row.id)
    },
    get searches() {
      return requests.map((r) => r.split('/records')[1])
    },
    emit(...events: CenterToWeb[]) {
      act(() => {
        for (const event of events) send(event)
      })
    },
    ack(snapshot = session) {
      act(() => send({ type: 'subscribed', session: snapshot }))
    },
    status(next: LiveStatus) {
      act(() => {
        status = next
        for (const fn of observers) fn()
      })
    },
    async settled() {
      await waitFor(() => expect(result.current.loading || result.current.refreshing).toBe(false))
    },
  }
}

it('listens before subscribing even in StrictMode and removes subscriptions, listeners and status observers on leave', async () => {
  const app = open(() => page([message(5)]), true)
  await app.settled()
  expect(app.ids).toEqual([5])
  expect(app.listeners.size).toBe(1)
  expect(app.observers.size).toBe(1)
  app.unmount()
  expect(app.subscriptions.at(-1)).toBe('-s')
  expect(app.listeners.size + app.observers.size).toBe(0)
})

it('only starts on subscribed, reads each time and ignores other sessions', async () => {
  const app = open(() => page([message(7)]))
  app.emit(
    { type: 'session', session },
    { type: 'turn', sessionId: 's', turn },
    { type: 'subscribed', session: { ...session, id: 'other' } },
  )
  await act(async () => {
    await app.view.refresh()
  })
  expect(app.view.session).toBeUndefined()
  expect(app.view.subscribed).toBe(false)
  expect(app.requests).toEqual([])
  app.ack()
  await app.settled()
  expect(app.view.subscribed).toBe(true)
  app.emit(
    { ...activity, sessionId: 'other' },
    { type: 'record', sessionId: 'other', record: message(11) },
    { type: 'session_removed', sessionId: 'other' },
  )
  expect(app.view.activities).toEqual([])
  expect(app.ids).toEqual([7])
  app.ack()
  await app.settled()
  expect(app.searches).toEqual(['', '?after=7'])
})

it('merges a slow page with pushed records and early answers; replaces live text with the stored message', async () => {
  const slow = gate()
  const app = open(async () => {
    await slow.hold
    return page([
      message(1),
      approval(4),
      { kind: 'agent_message', messageId: 'm', turnId: 'turn', at, id: 7, body: { text: 'whole' } },
    ])
  })
  app.ack()
  app.emit(
    delta,
    activity,
    { ...delta, event: { kind: 'usage', used: 2, size: 7 } },
    { type: 'record', sessionId: 's', record: message(9) },
    {
      type: 'approval',
      sessionId: 's',
      recordId: 4,
      state: { status: 'answered', optionId: 'yes' },
    },
  )
  expect(app.view.messages[0]?.text).toBe('half')
  expect(app.view.activities[0]?.title).toBe('check')
  expect(app.view.usage?.size).toBe(7)
  slow.release()
  await app.settled()
  app.emit(delta)
  expect(app.ids).toEqual([1, 4, 7, 9])
  expect(app.view.records[1]).toMatchObject({
    body: { state: { status: 'answered', optionId: 'yes' } },
  })
  expect(app.view.messages).toEqual([])
})

it('shares one automatic retry on double click and keeps a failed page retryable', async () => {
  let tries = 0
  const app = open((q) =>
    q === ''
      ? page([message(7), message(11)], true)
      : ++tries <= 2
        ? HttpResponse.error()
        : page([message(2)]),
  )
  app.ack()
  await app.settled()
  expect(app.view.hasMore).toBe(true)
  await act(async () => {
    await Promise.all([app.view.loadOlder(), app.view.loadOlder()])
  })
  expect(tries).toBe(2)
  expect(app.view.olderError?.code).toBe('internal')
  expect(app.ids).toEqual([7, 11])
  expect(app.view.loadingOlder).toBe(false)
  await act(async () => {
    await app.view.loadOlder()
  })
  expect(app.view.olderError).toBeUndefined()
  expect(app.ids).toEqual([2, 7, 11])
  expect(app.view.hasMore).toBe(false)
  await act(async () => {
    await app.view.loadOlder()
  })
  expect(app.searches).toEqual(['', '?before=7', '?before=7', '?before=7'])
})

it('does not skip unloaded history if an older push preceded the first page', async () => {
  const app = open((q) => (q === '' ? page([message(55)], true) : page([message(8), message(10)])))
  app.ack()
  app.emit({ type: 'record', sessionId: 's', record: message(8) })
  await app.settled()
  await act(async () => {
    await app.view.loadOlder()
  })
  expect(app.searches).toEqual(['', '?before=55'])
  expect(app.ids).toEqual([8, 10, 55])
})

it('finds all still pending approvals of an active turn even if they are several pages back', async () => {
  const app = open((q) =>
    q === ''
      ? page([approval(40)], true)
      : q === '?before=40'
        ? page([approval(5)], true)
        : page([message(2)], true),
  )
  app.ack({ ...session, currentTurn: { ...turn, status: 'awaiting_approval' } })
  await app.settled()
  expect(app.searches).toEqual(['', '?before=40', '?before=5'])
  expect(app.ids).toEqual([2, 5, 40])
  expect(app.view.hasMore).toBe(true)
})

it('refreshes from before the oldest pending approval to the last page after a disconnect', async () => {
  const app = open((q) =>
    q === ''
      ? page([message(3), approval(8), approval(10)])
      : q === '?after=7'
        ? page([approval(8, 'answered'), approval(10, 'expired')], true)
        : page([message(14)]),
  )
  app.ack()
  await app.settled()
  app.emit(delta, activity)
  app.status('reconnecting')
  expect(app.view.subscribed).toBe(false)
  expect(app.view.activities).toEqual([])
  expect(app.ids).toEqual([3, 8, 10])
  app.status('online')
  app.emit({ type: 'session', session: { ...session, title: 'not subscribed' } })
  expect(app.searches).toEqual([''])
  app.ack()
  await app.settled()
  expect(app.searches).toEqual(['', '?after=7', '?after=10'])
  expect(app.ids).toEqual([3, 8, 10, 14])
  expect(app.view.records[1]).toEqual(approval(8, 'answered'))
  expect(app.view.records[2]).toEqual(approval(10, 'expired'))
})

it('includes record one without ever asking for after=0', async () => {
  const app = open((q) =>
    q === ''
      ? page([approval(1)])
      : q === '?before=2'
        ? page([approval(1, 'answered')])
        : page([message(22)]),
  )
  app.ack()
  await app.settled()
  app.ack()
  await app.settled()
  expect(app.searches).toEqual(['', '?after=1', '?before=2'])
  expect(app.view.records[0]).toEqual(approval(1, 'answered'))
  expect(app.ids).toEqual([1, 22])
})

it.each([2, 37])(
  'keeps the first prompt when records 1 and %i appear during empty-session recovery',
  async (last) => {
    let created = false
    const app = open((q) => {
      // 两条记录都在查询后续记录时写入，推送还没送到就再次断线。
      if (q === '?after=1') {
        created = true
        return page([{ ...end, id: last }])
      }
      if (q === '?before=2' && created) return page([message(1)])
      return page()
    })
    app.ack({ ...session, currentTurn: null })
    await app.settled()
    expect(app.ids).toEqual([])
    for (let i = 0; i < 2; i++) {
      app.status('reconnecting')
      app.status('online')
      app.ack({ ...session, currentTurn: null })
      await app.settled()
    }
    expect(app.ids).toEqual([1, last])
    expect(app.view.hasMore).toBe(false)
    expect(app.searches).toEqual(['', '?after=1', '?before=2', '?after=' + last])
  },
)

it('does not confirm later records until the check for record one has finished', async () => {
  const stale = gate()
  let checks = 0
  const app = open(async (q) => {
    if (q === '?after=1') return page([reply(8)])
    if (q === '?before=2') {
      if (++checks === 1) await stale.hold
      return page([message(1)])
    }
    return page()
  })
  app.ack()
  await app.settled()
  app.ack()
  await waitFor(() => expect(checks).toBe(1))
  app.status('reconnecting')
  stale.release()
  app.status('online')
  app.ack()
  await app.settled()
  expect(app.ids).toEqual([1, 8])
  expect(checks).toBe(2)
})

it('fills the interval after an initially empty session even with more than one page', async () => {
  const app = open((q) =>
    q === '?after=1' ? page([message(3)], true) : q === '?after=3' ? page([message(9)]) : page(),
  )
  app.ack()
  await app.settled()
  app.ack()
  await app.settled()
  expect(app.ids).toEqual([3, 9])
  app.ack()
  await app.settled()
  expect(app.searches).toEqual(['', '?after=1', '?before=2', '?after=3', '?after=9'])
})

it('never moves past a gap if a pushed record arrives during recovery, even after a second disconnect', async () => {
  const slow = gate()
  let tries = 0
  const app = open(async (q) => {
    if (!q) return page([message(5)])
    if (q === '?after=5') return page([message(10)], true)
    if (q === '?after=10') {
      if (++tries === 1) await slow.hold
      return page([message(12), message(19)])
    }
    return page()
  })
  app.ack()
  await app.settled()
  app.ack()
  await waitFor(() => expect(tries).toBe(1))
  app.emit({ type: 'record', sessionId: 's', record: message(19) })
  app.status('reconnecting')
  app.status('online')
  app.ack()
  await app.settled()
  slow.release()
  expect(app.ids).toEqual([5, 10, 12, 19])
  expect(app.searches.at(-1)).toBe('?after=10')
})

it('ends a turn on a durable end, rejects late activity and does not close a subsequent turn', async () => {
  const app = open(() => page([message(1)]))
  app.ack()
  await app.settled()
  app.emit(
    delta,
    activity,
    { type: 'record', sessionId: 's', record: end },
    activity,
    delta,
    { type: 'turn', sessionId: 's', turn },
    { type: 'session', session },
  )
  expect(app.view.session?.currentTurn).toBeNull()
  expect(app.view.messages).toEqual([])
  expect(app.view.activities).toEqual([])
  const next = { ...turn, id: 'next', index: 2 }
  app.emit(
    { type: 'turn', sessionId: 's', turn: next },
    { ...delta, turnId: 'next' },
    { type: 'turn', sessionId: 's', turn: { ...turn, status: 'failed', endedAt: at } },
    { type: 'record', sessionId: 's', record: end },
    activity,
  )
  expect(app.view.session?.currentTurn).toEqual(next)
  expect(app.view.messages[0]?.turnId).toBe('next')
  expect(app.view.activities).toEqual([])
  app.emit(
    { type: 'turn', sessionId: 's', turn: { ...next, status: 'completed', endedAt: at } },
    { ...activity, turnId: 'next' },
  )
  expect(app.view.session?.currentTurn).toBeNull()
  expect(app.view.messages).toEqual([])
  expect(app.view.activities).toEqual([])
})

it('treats repeated subscribed as new reads, cancelling a previous first page even before it answered', async () => {
  const slow = gate()
  let first: Request | undefined
  const app = open(async (_, request) => {
    if (first) return page([message(3)])
    first = request
    await slow.hold
    return page([message(1)])
  })
  app.ack()
  await waitFor(() => expect(!!first).toBe(true))
  app.ack()
  await app.settled()
  expect(first!.signal.aborted).toBe(true)
  slow.release()
  expect(app.ids).toEqual([3])
})

it('recovers an initial HTTP failure without dropping live messages and reloads session changes', async () => {
  let fail = true
  const app = open(() => (fail ? HttpResponse.error() : page([message(1)])))
  server.use(http.get('*/api/sessions/s', () => HttpResponse.json({ ...session, title: 'fresh' })))
  app.ack()
  app.emit(delta)
  await app.settled()
  expect(app.view.error?.code).toBe('internal')
  expect(app.view.messages).toHaveLength(1)
  fail = false
  await act(async () => {
    await app.view.refresh()
  })
  expect(app.view.error).toBeUndefined()
  expect(app.view.session?.title).toBe('fresh')
  expect(app.ids).toEqual([1])
  expect(app.view.messages).toHaveLength(1)
})

it('preserves a newer session push over an in-flight HTTP session response', async () => {
  const slow = gate()
  let called = false
  const app = open(() => page([message(1)]))
  server.use(
    http.get('*/api/sessions/s', async () => {
      called = true
      await slow.hold
      return HttpResponse.json(session)
    }),
  )
  app.ack()
  await app.settled()
  let done!: Promise<void>
  act(() => {
    done = app.view.refresh()
  })
  await waitFor(() => expect(called).toBe(true))
  app.emit({ type: 'session', session: { ...session, title: 'live' } })
  slow.release()
  await act(async () => await done)
  expect(app.view.session?.title).toBe('live')
})

it('applies a changed selection without overwriting the current turn and checks a late result against the center', async () => {
  const app = open(() => page([message(1)]))
  const selected = { ...session, currentTurn: null, chosenOptions: { model: 'chosen' } }
  const fresh = { ...session, chosenOptions: { model: 'fresh' } }
  server.use(http.get('*/api/sessions/s', () => HttpResponse.json(fresh)))
  app.ack()
  await app.settled()
  act(() => {
    expect(app.view.applyOptions(selected)).toBe(true)
  })
  expect(app.view.session?.chosenOptions.model).toBe('chosen')
  expect(app.view.session?.currentTurn).toEqual(turn)
  const apply = app.view.applyOptions
  app.emit({ type: 'session', session: { ...session, chosenOptions: { model: 'changed' } } })
  act(() => {
    expect(apply(selected)).toBe(false)
  })
  expect(app.view.session?.chosenOptions.model).toBe('changed')
  await waitFor(() => expect(app.view.session?.chosenOptions.model).toBe('fresh'))
})

it('does not leak data or apply late responses after switching sessions', async () => {
  const slow = gate()
  let stale: Request | undefined
  const app = open(async (_, request) => {
    if (new URL(request.url).pathname.includes('/next/')) return page([message(100)])
    stale = request
    await slow.hold
    return page([message(10)])
  })
  app.ack()
  app.emit(delta)
  const before = app.view
  await waitFor(() => expect(!!stale).toBe(true))
  app.rerender('next')
  expect(stale!.signal.aborted).toBe(true)
  expect(app.view.messages).toEqual([])
  expect(app.view.session).toBeUndefined()
  app.ack({ ...session, id: 'next' })
  await app.settled()
  slow.release()
  await act(async () => {
    expect(before.applyOptions(session)).toBe(false)
    await before.refresh()
  })
  expect(app.ids).toEqual([100])
  expect(app.requests).toEqual(['/api/sessions/s/records', '/api/sessions/next/records'])
  expect(app.subscriptions.slice(-2)).toEqual(['-s', 'next'])
})

it.each(['push', '404'] as const)(
  'treats %s removal as final and ignores late pushes',
  async (how) => {
    const app = open(() =>
      how === 'push'
        ? page([message(1)])
        : HttpResponse.json({ error: { code: 'session_not_found' } }, { status: 404 }),
    )
    app.ack()
    await app.settled()
    if (how === 'push') app.emit({ type: 'session_removed', sessionId: 's' })
    app.emit(delta, { type: 'session', session }, { type: 'subscribed', session })
    expect(app.view.removed).toBe(true)
    expect(app.view.error?.code).toBe('session_not_found')
    expect(app.view.session).toBeUndefined()
    expect(app.view.subscribed).toBe(false)
    expect(app.view.messages).toEqual([])
    expect(app.ids).toEqual([])
    expect(app.subscriptions.at(-1)).toBe('-s')
  },
)

it('refuses to treat a path as a session id', () => {
  const app = open(() => page(), false, '../other')
  expect(app.subscriptions).toEqual([])
  expect(app.view.error?.code).toBe('session_not_found')
})

it('does not skip the first record if several reconnects saw a completely empty session', async () => {
  let created = false
  const app = open((q) => (created && q === '?before=2' ? page([message(1)]) : page()))
  app.ack()
  await app.settled()
  app.ack()
  await app.settled()
  created = true
  app.ack()
  await app.settled()
  expect(app.ids).toEqual([1])
  app.ack()
  await app.settled()
  expect(app.searches).toEqual(['', '?after=1', '?before=2', '?after=1', '?before=2', '?after=1'])
})

it('does not revive a completed turn after a session snapshot shows that no turn is active', async () => {
  const app = open(() => page([message(1)]))
  app.ack()
  await app.settled()
  app.emit(
    delta,
    { type: 'session', session: { ...session, currentTurn: null } },
    { type: 'turn', sessionId: 's', turn },
    activity,
  )
  expect(app.view.activities).toEqual([])
  expect(app.view.session?.currentTurn).toBeNull()
})

it('stops displaying an old turn if an ending push for a later turn overtakes it', async () => {
  const app = open(() => page([message(1)]))
  app.ack()
  await app.settled()
  app.emit(delta, {
    type: 'turn',
    sessionId: 's',
    turn: { ...turn, id: 'newer', index: 2, endedAt: at, status: 'failed' },
  })
  expect(app.view.session?.currentTurn).toBeNull()
  expect(app.view.messages).toEqual([])
})

it('does not overwrite a second choice that came back to its original value', async () => {
  const app = open(() => page([message(9)]))
  server.use(http.get('*/api/sessions/s', () => HttpResponse.json(session)))
  app.ack()
  await app.settled()
  const apply = app.view.applyOptions
  const interim = { ...session, chosenOptions: { mode: 'changed' } }
  app.emit({ type: 'session', session: interim }, { type: 'session', session })
  act(() => {
    expect(apply(interim)).toBe(false)
  })
  expect(app.view.session?.chosenOptions).toEqual({})
  await app.settled()
  expect(app.view.session?.chosenOptions).toEqual({})
})

it('accepts an HTTP page with over ten thousand elements and a long complete message', async () => {
  const long = 'a'.repeat(1024 * 1024)
  const rows = Array.from({ length: 11 }, (_, i) => {
    const row = approval(i + 2, 'answered')
    row.body.detail.paths = Array.from({ length: 1000 }, (_, n) => 'item-' + n)
    return row
  })
  const app = open(() =>
    page([
      message(1),
      ...rows,
      { kind: 'agent_message', messageId: 'm', id: 14, turnId: 'turn', at, body: { text: long } },
    ]),
  )
  app.ack()
  await app.settled()
  expect(app.view.error).toBeUndefined()
  expect(app.view.records).toHaveLength(13)
  const last = app.view.records.at(-1)
  expect(last?.kind === 'agent_message' && last.body.text.length).toBe(long.length)
  const row = app.view.records[11]
  expect(row?.kind === 'approval' && row.body.detail.paths?.length).toBe(1000)
})

it('stops with an error instead of looping on empty continuation pages', async () => {
  const app = open(() => page([], true))
  app.ack()
  await app.settled()
  expect(app.requests).toHaveLength(1)
  expect(app.view.error?.code).toBe('internal')
})

it('deduplicates an overlapping final page without moving the cursor backwards', async () => {
  const app = open((q) => (q ? page([message(4)]) : page([message(4), message(8)])))
  app.ack()
  await app.settled()
  app.ack()
  await app.settled()
  expect(app.view.error).toBeUndefined()
  app.ack()
  await app.settled()
  expect(app.ids).toEqual([4, 8])
  expect(app.searches).toEqual(['', '?after=8', '?after=8'])
})

it('rejects a non-advancing continuation instead of looping', async () => {
  const app = open((q) => page([message(4)], !!q))
  app.ack()
  await app.settled()
  app.ack()
  await app.settled()
  expect(app.view.error?.code).toBe('internal')
  expect(app.searches).toEqual(['', '?after=4'])
})

it('reconnects across an interrupted first page without treating a pushed prompt as complete history', async () => {
  const initial = gate()
  const started = gate()
  let first = true
  const app = open(async (q) => {
    if (first) {
      first = false
      started.release()
      await initial.hold
      return page()
    }
    if (!q) return page([reply(80)], true)
    if (q === '?before=80') return page([approval(70)], true)
    if (q === '?before=70') return page([message(5)], true)
    return page([{ ...message(1), turnId: 'previous' }])
  })
  app.ack({ ...session, currentTurn: null })
  await started.hold
  app.emit(
    { type: 'record', sessionId: 's', record: message(5) },
    { type: 'turn', sessionId: 's', turn },
  )
  app.status('reconnecting')
  initial.release()
  app.status('online')
  app.ack({ ...session, currentTurn: { ...turn, status: 'awaiting_approval' } })
  await app.settled()
  expect(app.ids).toEqual([5, 70, 80])
  expect(app.view.records[1]).toEqual(approval(70))
  expect(app.view.hasMore).toBe(true)
  await act(async () => app.view.loadOlder())
  expect(app.searches).toEqual(['', '', '?before=80', '?before=70', '?before=5'])
  expect(app.ids).toEqual([1, 5, 70, 80])
})

it('rechecks a stale pushed approval when the first read failed and the turn already ended', async () => {
  let fail = true
  const app = open((q) => {
    if (fail) return HttpResponse.json({ error: { code: 'internal' } }, { status: 503 })
    if (!q) return page([reply(90), end], true)
    if (q === '?before=90') return page([reply(60)], true)
    return page([message(1), approval(4, 'answered'), reply(20)])
  })
  server.use(
    http.get('*/api/sessions/s', () => HttpResponse.json({ ...session, currentTurn: null })),
  )
  app.ack()
  app.emit({ type: 'record', sessionId: 's', record: approval(4) })
  await app.settled()
  expect(app.view.error?.code).toBe('internal')
  fail = false
  await act(async () => app.view.refresh())
  expect(app.ids).toEqual([1, 4, 20, 60, 90, 99])
  expect(app.view.records[1]).toEqual(approval(4, 'answered'))
  expect(app.view.session?.currentTurn).toBeNull()
  expect(app.view.error).toBeUndefined()
})

it('still fills a gap below the latest page if a second disconnect interrupts the backfill', async () => {
  const stale = gate()
  let first = true
  let previous = 0
  const app = open(async (q) => {
    if (first) return HttpResponse.json({ error: { code: 'internal' } }, { status: 503 })
    if (!q) return page([reply(80)], true)
    if (q === '?after=80') return page([reply(90), end])
    if (q === '?before=80') {
      if (++previous === 1) await stale.hold
      return page([reply(50)], true)
    }
    return page([message(1), reply(8)])
  })
  app.ack()
  app.emit({ type: 'record', sessionId: 's', record: reply(8) })
  await app.settled()
  first = false
  app.ack()
  await waitFor(() => expect(previous).toBe(1))
  app.status('reconnecting')
  stale.release()
  app.status('online')
  app.ack({ ...session, currentTurn: null })
  await app.settled()
  expect(app.ids).toEqual([1, 8, 50, 80, 90, 99])
  expect(app.searches.slice(-3)).toEqual(['?after=80', '?before=80', '?before=50'])
  expect(app.view.hasMore).toBe(false)
})

it('remembers completed tool calls across reconnects of the same turn without displaying stale progress', async () => {
  const app = open((q) => (q ? page() : page([message(1)])))
  app.ack()
  await app.settled()
  const done: LivePush = {
    ...activity,
    event: {
      kind: 'activity',
      toolCallId: 'tool',
      toolKind: 'run',
      title: 'check',
      status: 'completed',
    },
  }
  const other: LivePush = {
    ...activity,
    event: {
      kind: 'activity',
      toolCallId: 'other',
      toolKind: 'run',
      title: 'other',
      status: 'pending',
    },
  }
  app.emit(activity, done, other, delta, { ...delta, event: { kind: 'usage', used: 2, size: 7 } })
  app.status('reconnecting')
  expect(app.view.activities).toEqual([])
  expect(app.view.messages).toEqual([])
  expect(app.view.usage).toBeUndefined()
  app.status('online')
  app.ack()
  await app.settled()
  app.emit(activity, other)
  expect(app.view.activities).toEqual([other.event])
  const next = { ...turn, id: 'next', index: 2 }
  app.emit({ type: 'turn', sessionId: 's', turn: next }, { ...activity, turnId: 'next' })
  expect(app.view.activities).toEqual([activity.event])
})
