import type { CenterToWeb, Session, WebToCenter } from '@nerveagents/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLiveSocket, type LiveEvent } from './ws.js'
import { api, ApiError } from './client.js'

const session: Session = {
  id: 'one',
  projectId: 'project',
  agent: 'codex',
  title: null,
  chosenOptions: {},
  options: null,
  currentTurn: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const sockets: Wire[] = []

/** close 故意不自动发事件。旧连接可以在新连接打开后才送到最后一条消息和关闭通知。 */
class Wire extends EventTarget {
  readonly sent: WebToCenter[] = []
  close = vi.fn()
  send = vi.fn((text: string) => {
    this.sent.push(JSON.parse(text))
  })
  constructor(readonly url: string) {
    super()
    sockets.push(this)
  }
  open() {
    this.dispatchEvent(new Event('open'))
  }
  push(message: LiveEvent) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }))
  }
  end(code = 1006) {
    this.dispatchEvent(new CloseEvent('close', { code }))
  }
}

const stops: (() => void)[] = []
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Wire)
})
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  sockets.length = 0
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function setup() {
  const me = vi.spyOn(api, 'request').mockResolvedValue({ serverVersion: '1', edgeVersion: '1' })
  const onUnauthorized = vi.fn()
  const onReconnected = vi.fn()
  const live = createLiveSocket({ onUnauthorized, onReconnected })
  const start = () => {
    const stop = live.start()
    stops.push(stop)
    return stop
  }
  return { live, me, onUnauthorized, onReconnected, start }
}

it('shares one connection, reports status and routes messages without confusing session and subscribed', () => {
  const { live, start } = setup()
  const status = vi.fn()
  const first = vi.fn()
  const second = vi.fn()
  const stopStatus = live.onStatus(status)
  const remove = live.listen(first)
  live.listen(second)
  expect(live.getStatus()).toBe('connecting')
  const stop1 = start()
  const stop2 = start()
  expect(sockets).toHaveLength(1)
  const line = sockets[0]!
  expect(line.url).toBe(new URL('/api/ws', location.href).href.replace(/^http/, 'ws'))
  line.open()
  expect(live.getStatus()).toBe('online')
  expect(status).toHaveBeenCalledTimes(1)
  line.push({ type: 'session', session })
  remove()
  line.push({ type: 'subscribed', session })
  expect(first.mock.calls).toEqual([[{ type: 'session', session }]])
  expect(second.mock.calls).toEqual([
    [{ type: 'session', session }],
    [{ type: 'subscribed', session }],
  ])
  stop1()
  stop1()
  expect(line.close).not.toHaveBeenCalled()
  stopStatus()
  stop2()
  expect(line.close).toHaveBeenCalledOnce()
  expect(status).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('subscribes once per session, even with two subscribers, and only unsubscribes after the last leaves', () => {
  const { live, start } = setup()
  const leave = live.subscribe('one')
  start()
  const leaveAgain = live.subscribe('one')
  live.subscribe('abandoned')()
  const line = sockets[0]!
  expect(line.sent).toEqual([])
  line.open()
  live.subscribe('two')
  leave()
  leave()
  expect(line.sent).toEqual([
    { type: 'subscribe', sessionId: 'one' },
    { type: 'subscribe', sessionId: 'two' },
  ])
  leaveAgain()
  expect(line.sent.at(-1)).toEqual({ type: 'unsubscribe', sessionId: 'one' })
})

it.each([4401, 1001, 1006])(
  'asks /me after code %i and restores just the current subscriptions after another tab signed in',
  async (code) => {
    const { live, me, start, onUnauthorized, onReconnected } = setup()
    const statuses: string[] = []
    live.onStatus(() => statuses.push(live.getStatus()))
    start()
    const line = sockets[0]!
    line.open()
    const leave = live.subscribe('old')
    live.subscribe('one')
    line.end(code)
    expect(live.getStatus()).toBe('reconnecting')
    leave()
    live.subscribe('two')
    await tick(999)
    expect(me).not.toHaveBeenCalled()
    await tick(1)
    expect(me).toHaveBeenCalledExactlyOnceWith('GET', '/me', undefined, {
      signal: expect.any(AbortSignal),
    })
    const next = sockets[1]!
    expect(next.sent).toEqual([])
    expect(onReconnected).not.toHaveBeenCalled()
    next.open()
    expect(next.sent).toEqual([
      { type: 'subscribe', sessionId: 'one' },
      { type: 'subscribe', sessionId: 'two' },
    ])
    expect(onReconnected).toHaveBeenCalledOnce()
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(statuses).toEqual(['online', 'reconnecting', 'online'])
  },
)

it('waits for /me before opening the next socket, then logs out only on a real 401', async () => {
  const { live, start, me, onUnauthorized } = setup()
  let refuse!: (reason: unknown) => void
  me.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)))
  start()
  sockets[0]!.end(1006)
  await tick(1500)
  expect(sockets).toHaveLength(1)
  refuse(new ApiError('unauthorized', 401))
  await tick(120_000)
  expect(onUnauthorized).toHaveBeenCalledOnce()
  expect(me).toHaveBeenCalledOnce()
  expect(sockets).toHaveLength(1)
  expect(live.getStatus()).not.toBe('online')
  expect(vi.getTimerCount()).toBe(0)
})

it('backs off to 30 seconds when /me fails and starts over after traffic resumes', async () => {
  const { live, start, me, onUnauthorized, onReconnected } = setup()
  for (const error of [
    new Error(),
    new ApiError('origin_mismatch', 403),
    new ApiError('internal', 500),
    new ApiError('rate_limited', 429),
    new Error(),
    new Error(),
  ])
    me.mockRejectedValueOnce(error)
  start()
  sockets[0]!.open()
  sockets[0]!.end(4401)
  for (const [i, wait] of [1, 2, 4, 8, 16, 30, 30].entries()) {
    await tick(wait * 1000 - 1)
    expect(me).toHaveBeenCalledTimes(i)
    expect(live.getStatus()).toBe('reconnecting')
    expect(sockets).toHaveLength(1)
    await tick(1)
  }
  expect(onUnauthorized).not.toHaveBeenCalled()
  sockets[1]!.open()
  sockets[1]!.push({ type: 'keepalive' })
  expect(onReconnected).toHaveBeenCalledOnce()
  sockets[1]!.end()
  await tick(1000)
  expect(sockets).toHaveLength(3)
})

it('uses all traffic to reset the 30 second deadline; silence, including a stalled handshake, reconnects', async () => {
  const { live, start, me } = setup()
  start()
  const line = sockets[0]!
  line.open()
  await tick(29_999)
  line.push({ type: 'keepalive' })
  await tick(29_999)
  line.push({ type: 'machine_removed', machineId: 'm' })
  await tick(29_999)
  expect(live.getStatus()).toBe('online')
  await tick(1)
  expect(live.getStatus()).toBe('reconnecting')
  expect(line.close).toHaveBeenCalledOnce()
  await tick(1000)
  expect(me).toHaveBeenCalledOnce()
  await tick(30_000)
  expect(sockets[1]!.close).toHaveBeenCalledOnce()
})

it('aborts a hung login check and ignores its late response', async () => {
  const { start, me, onUnauthorized } = setup()
  let refuse!: (reason: unknown) => void
  me.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)))
  start()
  sockets[0]!.end()
  await tick(33_000)
  expect(me.mock.calls[0]![3]?.signal?.aborted).toBe(true)
  expect(sockets).toHaveLength(2)
  refuse(new ApiError('unauthorized', 401))
  await tick(1)
  expect(onUnauthorized).not.toHaveBeenCalled()
})

it('can unmount and mount again under StrictMode; late messages, close and open are ignored', async () => {
  const { live, start, me } = setup()
  const got = vi.fn()
  live.listen(got)
  live.subscribe('one')
  const stop = start()
  const old = sockets[0]!
  stop()
  start()
  sockets[1]!.open()
  old.open()
  old.push({ type: 'session_removed', sessionId: 'one' })
  old.end(4401)
  await tick(2000)
  expect(old.sent).toEqual([])
  expect(sockets[1]!.sent).toEqual([{ type: 'subscribe', sessionId: 'one' }])
  expect(got).not.toHaveBeenCalled()
  expect(me).not.toHaveBeenCalled()
  expect(live.getStatus()).toBe('online')
})

it('stops retrying on cleanup, aborts the pending request, and does not log out the next owner', async () => {
  const { start, me, onUnauthorized } = setup()
  let refuse!: (reason: unknown) => void
  me.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)))
  const stop = start()
  sockets[0]!.end(4401)
  await tick(1000)
  stop()
  expect(me.mock.calls[0]![3]?.signal?.aborted).toBe(true)
  const stopAgain = start()
  sockets[1]!.open()
  refuse(new ApiError('unauthorized', 401))
  await tick(0)
  expect(onUnauthorized).not.toHaveBeenCalled()
  sockets[1]!.end()
  stopAgain()
  await tick(40_000)
  expect(me).toHaveBeenCalledOnce()
  expect(sockets).toHaveLength(2)
})

it('coalesces error and close and recovers even when subscription writes throw', async () => {
  const { live, start, me, onReconnected } = setup()
  start()
  const line = sockets[0]!
  line.open()
  line.dispatchEvent(new Event('error'))
  line.end()
  await tick(1000)
  expect(me).toHaveBeenCalledOnce()
  live.subscribe('one')
  sockets[1]!.send.mockImplementationOnce(() => {
    throw new Error()
  })
  sockets[1]!.open()
  expect(live.getStatus()).toBe('reconnecting')
  expect(onReconnected).not.toHaveBeenCalled()
  await tick(2000)
  sockets[2]!.open()
  expect(sockets[2]!.sent).toEqual([{ type: 'subscribe', sessionId: 'one' }])
  expect(live.getStatus()).toBe('online')
})

it.each([
  '{',
  'null',
  '[]',
  '{"type":"unknown"}',
  '{"type":"record","sessionId":"one"}',
  '{"type":"session_removed","sessionId":[]}',
  '{"type":"machine","machine":{"id":42}}',
  '{"type":"record","sessionId":"one","record":{"id":-1,"body":{}}}',
  '{"type":"live","sessionId":"one","turnId":true,"event":{"kind":"activity"}}',
  new Blob(),
])('recovers without forwarding malformed frames (%#)', (data) => {
  const { live, start } = setup()
  const got = vi.fn()
  live.listen(got)
  start()
  sockets[0]!.open()
  sockets[0]!.dispatchEvent(new MessageEvent('message', { data }))
  expect(got).not.toHaveBeenCalled()
  expect(live.getStatus()).toBe('reconnecting')
  expect(sockets[0]!.close).toHaveBeenCalledOnce()
})

it('recovers when constructing a WebSocket fails', async () => {
  const { live, start, me } = setup()
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor() {
        throw new Error()
      }
    },
  )
  start()
  expect(live.getStatus()).toBe('reconnecting')
  vi.stubGlobal('WebSocket', Wire)
  await tick(1000)
  expect(me).toHaveBeenCalledOnce()
  expect(sockets).toHaveLength(1)
})

it('keeps the requested subscription through a write failure on an already open connection', async () => {
  const { live, start } = setup()
  start()
  const line = sockets[0]!
  line.open()
  line.send.mockImplementationOnce(() => {
    throw new Error()
  })
  expect(() => live.subscribe('one')).not.toThrow()
  expect(live.getStatus()).toBe('reconnecting')
  await tick(1000)
  sockets[1]!.open()
  expect(sockets[1]!.sent).toEqual([{ type: 'subscribe', sessionId: 'one' }])
})

it('does not keep a stale 30 second timeout from the previous socket', async () => {
  const { live, start } = setup()
  start()
  const line = sockets[0]!
  line.open()
  await tick(29_000)
  line.end()
  await tick(1000)
  sockets[1]!.open()
  await tick(29_999)
  expect(live.getStatus()).toBe('online')
  expect(sockets[1]!.close).not.toHaveBeenCalled()
})

it('forwards all eleven kinds in wire order, including repeats', () => {
  const { live, start } = setup()
  const received: LiveEvent[] = []
  live.listen((message) => received.push(message))
  start()
  const line = sockets[0]!
  line.open()
  const sessionId = session.id
  const at = session.createdAt
  const events: CenterToWeb[] = [
    { type: 'keepalive' },
    { type: 'session', session },
    { type: 'subscribed', session },
    { type: 'subscribed', session },
    {
      type: 'turn',
      sessionId,
      turn: { id: 't', index: 1, startedAt: at, endedAt: null, status: 'running' },
    },
    { type: 'approval', sessionId, recordId: 2, state: { status: 'expired' } },
    {
      type: 'record',
      sessionId,
      record: { id: 1, turnId: 't', at, kind: 'user_message', body: { text: '提问' } },
    },
    {
      type: 'live',
      sessionId,
      turnId: 't',
      event: { kind: 'message_delta', messageId: 'm', offset: 0, text: '回答' },
    },
    { type: 'command', command: { id: 'c', kind: 'prompt', sessionId, status: 'done' } },
    {
      type: 'machine',
      machine: {
        id: 'm',
        name: 'test',
        status: 'offline',
        lastSeenAt: null,
        edgeVersion: null,
        os: null,
        agents: [],
      },
    },
    { type: 'session_removed', sessionId },
    { type: 'machine_removed', machineId: 'm' },
  ]
  for (const event of events) line.push(event)
  expect(received).toEqual(events)
})

it('keeps a second registration of the same function alive when the first leaves', () => {
  const { live, start } = setup()
  const got = vi.fn()
  const changed = vi.fn()
  const first = live.listen(got)
  const firstStatus = live.onStatus(changed)
  live.listen(got)
  live.onStatus(changed)
  first()
  firstStatus()
  start()
  sockets[0]!.open()
  sockets[0]!.push({ type: 'keepalive' })
  expect(got).toHaveBeenCalledOnce()
  expect(changed).toHaveBeenCalledOnce()
})

it('shares a subscription made twice on a connection that is already online', () => {
  const { live, start } = setup()
  start()
  const line = sockets[0]!
  line.open()
  const first = live.subscribe('one')
  const second = live.subscribe('one')
  second()
  expect(line.sent).toEqual([{ type: 'subscribe', sessionId: 'one' }])
  first()
  expect(line.sent).toEqual([
    { type: 'subscribe', sessionId: 'one' },
    { type: 'unsubscribe', sessionId: 'one' },
  ])
})

it.each([
  {
    type: 'approval',
    sessionId: 'one',
    recordId: '9007199254740993',
    state: { status: 'pending' },
  },
  { type: 'timeline_changed', view: 2, epoch: 'epoch', sessionId: 'one', revision: '11' },
])('a legacy socket reconnects exactly once on a new $type frame', async (message) => {
  const { live, start, onReconnected, me } = setup()
  const got = vi.fn()
  live.listen(got)
  start()
  live.subscribe('one')
  sockets[0]!.open()
  sockets[0]!.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }))
  expect(got).not.toHaveBeenCalled()
  expect(sockets[0]!.close).toHaveBeenCalledOnce()
  await tick(1000)
  expect(me).toHaveBeenCalledOnce()
  expect(sockets).toHaveLength(2)
  sockets[1]!.open()
  expect(sockets[1]!.sent).toEqual([{ type: 'subscribe', sessionId: 'one' }])
  await tick(2000)
  expect(sockets).toHaveLength(2)
  expect(onReconnected).toHaveBeenCalledOnce()
})

function historySocket() {
  const live = createLiveSocket({ view: 2, onUnauthorized: vi.fn(), onReconnected: vi.fn() })
  const received: LiveEvent[] = []
  live.listen((message) => received.push(message))
  live.subscribe(session.id)
  stops.push(live.start())
  const line = sockets.at(-1)!
  line.open()
  return { line, live, received }
}

it('uses the requested history view and preserves exact revisions', () => {
  const { line, live, received } = historySocket()
  expect(new URL(line.url).search).toBe('?view=2')
  const version = { view: 2, epoch: 'one', revision: '9007199254740993' } as const
  const subscribed = { type: 'subscribed', session, ...version } as const
  const changed = { type: 'timeline_changed', sessionId: session.id, ...version } as const
  line.push(subscribed)
  line.push(changed)
  expect(received).toEqual([subscribed, changed])
  expect(live.getStatus()).toBe('online')
})

it.each([
  {},
  { view: 2 },
  { view: 2, epoch: 'one', revision: 1 },
  ...['01', '9223372036854775808', '1.2', '-1', ''].map((revision) => ({
    view: 2,
    epoch: 'one',
    revision,
  })),
])('stops all retries on an incompatible subscription %j', async (fields) => {
  const { line, live, received } = historySocket()
  line.push({ type: 'subscribed', session, ...fields } as LiveEvent)
  expect(live.getStatus()).toBe('mismatch')
  line.end()
  live.reconnect?.()
  line.push({ type: 'session', session })
  await tick(300_000)
  expect(line.close).toHaveBeenCalledOnce()
  expect(received).toHaveLength(0)
  expect(sockets).toHaveLength(1)
})

it('can invalidate in-flight login verification after an incompatible snapshot', async () => {
  let finish!: () => void
  vi.spyOn(api, 'request').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({})
      }),
  )
  const { live } = historySocket()
  live.reconnect?.()
  await tick(1000)
  live.mismatch?.()
  finish()
  await tick(300_000)
  expect(live.getStatus()).toBe('mismatch')
  expect(sockets).toHaveLength(1)
})
