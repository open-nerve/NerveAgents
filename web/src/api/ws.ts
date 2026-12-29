import type { CenterToWeb, Me, WebToCenter } from '@nerveagents/protocol'
import { wsUrl } from './base.js'
import { api, ApiError } from './client.js'

export type LiveStatus = 'connecting' | 'online' | 'reconnecting'
type Stop = () => void
type Listener = (event: CenterToWeb) => void

export interface LiveSocket {
  start(): Stop
  listen(fn: Listener): Stop
  subscribe(sessionId: string): Stop
  getStatus(): LiveStatus
  onStatus(fn: () => void): Stop
}

const SILENCE_MS = 30_000
const FIRST_RETRY_MS = 1000
const MAX_RETRY_MS = 30_000

const id = (value: unknown) => typeof value === 'string' && value.length > 0
const recordId = (n: number) => Number.isSafeInteger(n) && n > 0

// 网页随中心一起发布。这里只检查事件外层，内容的契约由中心保证。
// 遇到无法辨认的事件要重新订阅、从中心补齐记录，不能默默跳过。
function read(data: unknown): CenterToWeb | undefined {
  if (typeof data !== 'string') return
  let e: CenterToWeb
  try {
    e = JSON.parse(data)
  } catch {
    return
  }
  switch (e?.type) {
    case 'keepalive':
      return e
    case 'subscribed':
    case 'session':
      return id(e.session?.id) ? e : undefined
    case 'machine':
      return id(e.machine?.id) ? e : undefined
    case 'command':
      return id(e.command?.id) ? e : undefined
    case 'session_removed':
      return id(e.sessionId) ? e : undefined
    case 'machine_removed':
      return id(e.machineId) ? e : undefined
    case 'approval':
      return id(e.sessionId) && recordId(e.recordId) && id(e.state?.status) ? e : undefined
    case 'record':
      return id(e.sessionId) && recordId(e.record?.id) && e.record.body ? e : undefined
    case 'turn':
      return id(e.sessionId) && id(e.turn?.id) ? e : undefined
    case 'live':
      return id(e.sessionId) && id(e.turnId) && id(e.event?.kind) ? e : undefined
  }
}

function once(stop: Stop): Stop {
  let done = false
  return () => {
    if (done) return
    done = true
    stop()
  }
}

export function createLiveSocket(options: {
  onUnauthorized(): void
  onReconnected(me: Me): void
}): LiveSocket {
  const listeners = new Set<Listener>()
  const observers = new Set<() => void>()
  const sessions = new Map<string, number>()
  let owners = 0
  let status: LiveStatus = 'connecting'
  let line: WebSocket | undefined
  let checking: AbortController | undefined
  let delay = FIRST_RETRY_MS
  let timer: ReturnType<typeof setTimeout> | undefined

  function transition(next: LiveStatus) {
    if (status === next) return
    status = next
    for (const observe of observers) observe()
  }

  // 等重试、查登录、握手、等待下一条推送，任何时候只处于其中一个阶段。
  function arm(ms: number, run: () => void) {
    clearTimeout(timer)
    timer = setTimeout(run, ms)
  }

  function clear() {
    clearTimeout(timer)
    checking?.abort()
    checking = undefined
    // 先断开引用，旧连接的最后几个事件不能再影响新连接。
    const previous = line
    line = undefined
    previous?.close()
  }

  function retry() {
    clear()
    arm(delay, () => void checkLogin())
    delay = Math.min(delay * 2, MAX_RETRY_MS)
    transition('reconnecting')
  }

  // 另一个标签页重新登录，旧连接会以 4401 结束，但浏览器已经拿到新 Cookie。
  // 只有现在的 /me 回答 401 才是退出，中心或网络不通时继续等。
  async function checkLogin() {
    const request = new AbortController()
    let account: Me
    checking = request
    arm(SILENCE_MS, retry)
    try {
      account = await api.request<Me>('GET', '/me', undefined, { signal: request.signal })
    } catch (error) {
      if (request.signal.aborted) return
      if (error instanceof ApiError && error.status === 401) {
        clear()
        options.onUnauthorized()
      } else retry()
      return
    }
    if (request.signal.aborted) return
    checking = undefined
    connect(account)
  }

  function send(socket: WebSocket, message: WebToCenter): boolean {
    try {
      socket.send(JSON.stringify(message))
      return true
    } catch {
      retry()
      return false
    }
  }

  function connect(account?: Me) {
    let socket: WebSocket
    try {
      socket = new WebSocket(wsUrl())
    } catch {
      retry()
      return
    }
    line = socket
    arm(SILENCE_MS, retry)
    const lost = () => {
      if (line === socket) retry()
    }
    socket.addEventListener('close', lost)
    socket.addEventListener('error', lost)
    socket.addEventListener('open', () => {
      if (line !== socket) return
      arm(SILENCE_MS, retry)
      for (const sessionId of sessions.keys()) {
        if (!send(socket, { type: 'subscribe', sessionId })) return
      }
      const recovered = status === 'reconnecting'
      transition('online')
      if (recovered && line === socket && account) options.onReconnected(account)
    })
    socket.addEventListener('message', ({ data }) => {
      if (line !== socket) return
      const message = read(data)
      if (!message) return retry()
      // 握手成功后立即断开的故障也要退避，收到正常推送才重置。
      delay = FIRST_RETRY_MS
      arm(SILENCE_MS, retry)
      for (const fn of listeners) fn(message)
    })
  }

  return {
    getStatus: () => status,
    onStatus(fn) {
      const observe = () => fn()
      observers.add(observe)
      return () => observers.delete(observe)
    },
    listen(fn) {
      const listener: Listener = (event) => fn(event)
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start() {
      if (++owners === 1) connect()
      return once(() => {
        if (--owners !== 0) return
        clear()
        delay = FIRST_RETRY_MS
        transition('connecting')
      })
    },
    subscribe(sessionId) {
      const count = sessions.get(sessionId) ?? 0
      sessions.set(sessionId, count + 1)
      if (count === 0 && status === 'online' && line) send(line, { type: 'subscribe', sessionId })
      return once(() => {
        const remaining = sessions.get(sessionId)! - 1
        if (remaining > 0) {
          sessions.set(sessionId, remaining)
        } else {
          sessions.delete(sessionId)
          if (status === 'online' && line) send(line, { type: 'unsubscribe', sessionId })
        }
      })
    },
  }
}
