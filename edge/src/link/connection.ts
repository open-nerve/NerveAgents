// 到中心的连接：连上、握手、发现断了、再连。不懂消息的意思，也不保证送到：
// `send` 收下的也可能丢在路上，由上一层靠中心的确认补发
import {
  PROTOCOL_VERSION,
  type CenterToEdge,
  type EdgeToCenter,
  type Hello,
  type HelloRejected,
} from '@nerveagents/protocol'
import { parseCenterToEdge, ProtocolError } from '@nerveagents/protocol/validate'
import WebSocket from 'ws'
import type { Clock } from '../clock.js'
import type { EdgeConfig } from '../config/config.js'
import { codeOf } from '../errors.js'
import type { Logger } from '../log.js'
import { createBackoff } from './backoff.js'

const PATH = '/api/edge/ws'
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024
/** 从开始连到收到 `hello_ok` */
const HANDSHAKE_MS = 20_000
/** 中心每 10 秒发一次心跳 */
const SILENCE_MS = 30_000
/** 在线这么久才算连稳了，下次断线从 1 秒等起 */
const STEADY_MS = 30_000
/** 版本不对、被顶掉之后，隔这么久再连 */
const LONG_WAIT_MS = 5 * 60_000
const REPEAT_LOG_MS = 10 * 60_000
/** 说了要关闭之后，最多等中心这么久，不管是哪一头先说的 */
const CLOSE_MS = 2000

/** 中心用这个关闭代码说明：又有一个程序用这台机器的凭证连上来，把这条顶掉了 */
export const CLOSE_REPLACED = 4001
const CLOSE_NORMAL = 1000
/** 没有收到关闭帧就断了 */
const CLOSE_ABNORMAL = 1006

export type LinkState = 'connecting' | 'online' | 'needs_upgrade' | 'replaced' | 'revoked'

export interface LinkEvents {
  /** 握手通过，已经可以发 */
  online(source: symbol): void
  /** 来源只在本机比较。每次重新握手都更换，不能沿用上一次的批次。 */
  message(m: CenterToEdge, source: symbol): void
  /** 和 `online` 成对。之后不再交出旧连接上的任何东西 */
  offline(): void
  state(state: LinkState): void
}

export interface Connection {
  readonly state: LinkState
  /** 最近一次连不上的原因，给人看。在线时没有 */
  readonly problem: string | undefined
  /** 不在线时返回 false，什么也不做 */
  send(m: EdgeToCenter): boolean
  /** 交给了系统、还没写出去的字节 */
  readonly buffered: number
  /** 在这之前 `send` 收下的都写出去了，或者断了 */
  drained(): Promise<void>
  start(events: LinkEvents): void
  /** 正常关闭，之后不再重连，`start` 也不起作用。不管叫几次，都等到关了才返回 */
  stop(): Promise<void>
}

/** 一条连接断了之后是什么状态，为什么 */
interface Ending {
  state: Exclude<LinkState, 'online'>
  problem: string
}

const lost = (problem: string): Ending => ({ state: 'connecting', problem })

/** 连不上时怎么办，看第一个对得上的 */
const HINTS: [RegExp, string][] = [
  [/^ECONNREFUSED$/, 'is the center running, and is serverUrl right?'],
  [/^(ENOTFOUND|EAI_AGAIN)$/, 'is the host name in serverUrl right?'],
  [
    /^CERT_(HAS_EXPIRED|NOT_YET_VALID)$/,
    'its certificate has expired or is not valid yet; is the clock of this machine right?',
  ],
  [
    /^ERR_TLS_CERT_ALTNAME_INVALID$/,
    'its certificate is for another host name; is the one in serverUrl right?',
  ],
  [
    /^ERR_SSL_.*ALERT_.*CERTIFICATE/,
    'the center rejected the client certificate; check its TLS settings',
  ],
  [
    /CERT|SIGNATURE/,
    'its certificate is not trusted; name your own authority in NODE_EXTRA_CA_CERTS',
  ],
  [/^(EPROTO|ERR_SSL_.*)$/, 'does the center use https?'],
  [/^/, 'does the center run at the address in serverUrl?'],
]

/** 说明里只有我们自己的话、主机名和代号。原来的报错里可能有对方的原话 */
function failure(host: string, { code = 'no code' }: NodeJS.ErrnoException): Ending {
  if (code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
    return lost(`${host} sent a message of more than 4 MiB`)
  }
  const [, hint] = HINTS.find(([codes]) => codes.test(code))!
  return lost(`the connection to ${host} failed (${code}): ${hint}`)
}

function refusal(host: string, status = 0): Ending {
  let hint = 'is the path in serverUrl right, and does the proxy let WebSockets through?'
  if (status >= 300 && status < 400)
    hint = 'redirects are not followed, set serverUrl to the target'
  if (status >= 500) hint = 'the center is not running or not ready'
  return lost(`${host} answered with HTTP status ${status}: ${hint}`)
}

function closing(host: string, code: number, accepted: boolean): Ending {
  if (code === CLOSE_REPLACED) {
    return {
      state: 'replaced',
      problem:
        'another program has connected with the credential of this machine: ' +
        'stop it, or enroll one of the two again',
    }
  }
  if (!accepted) {
    return lost(
      `${host} hung up without accepting this machine (${code}): see the log of the center`,
    )
  }
  if (code === CLOSE_ABNORMAL) return lost(`the connection to ${host} was lost`)
  return lost(`${host} closed the connection (${code})`)
}

function rejection({ reason, requiredProtocolVersion }: HelloRejected): Ending {
  if (reason === 'credential_invalid') {
    return {
      state: 'revoked',
      problem:
        'the center does not accept the credential of this machine: ' +
        'it has been removed, add the machine again',
    }
  }
  return {
    state: 'needs_upgrade',
    problem:
      `the center requires protocol version ${requiredProtocolVersion ?? 'unknown'}, ` +
      `this program has ${PROTOCOL_VERSION}: install the edge program that comes with the center`,
  }
}

/** `@types/ws` 还不认识 `closeTimeout` */
interface Options extends WebSocket.ClientOptions {
  closeTimeout: number
}

interface LineEvents {
  accepted(): void
  message(m: CenterToEdge): void
  ended(ending: Ending): void
}

/** 一条连接，从连到断。`ended` 最多一次，它之后、`close` 之后都不再交出任何东西 */
class Line {
  private readonly socket: WebSocket
  private readonly host: string
  private accepted = false
  private heardAt = 0
  private cancelTimer: () => void
  /** 最近交出去的那条写完了没有。写的次序就是交的次序 */
  written = Promise.resolve()

  constructor(
    url: string,
    hello: Hello,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly events: LineEvents,
  ) {
    this.host = new URL(url).host
    const options: Options = {
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: MAX_MESSAGE_BYTES,
      // `close` 要等 TCP 断了才来。等得太久，会先被当成没有动静，对方说的原因就丢了
      closeTimeout: CLOSE_MS,
    }
    this.socket = new WebSocket(url, options)
    this.cancelTimer = clock.after(HANDSHAKE_MS, () =>
      this.end(lost(`no answer from ${this.host} within 20 seconds`)),
    )
    this.socket.on('upgrade', ({ socket }) => {
      this.socket.on('open', () => {
        // 按字节算，不按消息：一条长消息在慢的线路上可以走好几分钟。
        // 不能早于 `open`：一有人听数据就开始流，和应答一起到的那几个字节 `ws` 就收不到了
        socket.prependListener('data', () => (this.heardAt = clock.monotonic()))
        try {
          this.socket.send(JSON.stringify(hello))
        } catch {
          this.end(lost(`the hello could not be sent to ${this.host}`))
        }
      })
    })
    this.socket.on('message', (data, isBinary) => {
      const m = this.read(data, isBinary)
      if (m) this.received(m)
    })
    this.socket.on('unexpected-response', (_, { statusCode }) =>
      this.end(refusal(this.host, statusCode)),
    )
    this.socket.on('error', (error) => this.end(failure(this.host, error)))
    this.socket.on('close', (code) => this.end(closing(this.host, code, this.accepted)))
  }

  send(m: EdgeToCenter): boolean {
    // 对方已经开始关闭时，`close` 事件可能还要等一会儿
    if (!this.accepted || this.socket.readyState !== WebSocket.OPEN) return false
    // 在 Promise 外面编码和发送，抛错时要当场告诉调用方这条没有交出去
    try {
      let done!: () => void
      const written = new Promise<void>((resolve) => (done = resolve))
      this.socket.send(JSON.stringify(m), () => done())
      this.written = written
      return true
    } catch {
      this.end(lost(`a message could not be sent to ${this.host}`))
      return false
    }
  }

  get buffered(): number {
    return this.socket.bufferedAmount
  }

  /** 已经交出去的先写完，再正常关闭。返回时已经关了，自己先断的也一样 */
  async close(): Promise<void> {
    this.release()
    if (this.socket.readyState === WebSocket.CLOSED) return
    const closed = new Promise((resolve) => this.socket.once('close', resolve))
    const cancel = this.clock.after(CLOSE_MS, () => this.socket.terminate())
    this.socket.close(CLOSE_NORMAL)
    await closed
    cancel()
  }

  private end(ending: Ending): void {
    this.release()
    this.socket.terminate()
    this.events.ended(ending)
  }

  /** 收回登记过的一切 */
  private release(): void {
    this.cancelTimer()
    this.socket.removeAllListeners()
    // 断开的途中还会报错，没有人听就成了没接住的错误
    this.socket.on('error', () => {})
  }

  private read(data: WebSocket.RawData, isBinary: boolean): CenterToEdge | undefined {
    let reason = 'binary'
    try {
      if (!isBinary) return parseCenterToEdge(data.toString())
    } catch (error) {
      // 仅隔离能识别的临时读取消息。消息类型不明或可靠回执损坏仍按原规则断线。
      try {
        const frame = JSON.parse(data.toString()) as { type?: unknown } | null
        if (frame?.type === 'tool_detail_read' || frame?.type === 'tool_detail_cancel') return
      } catch {
        // 不是完整的 JSON。
      }
      reason = error instanceof ProtocolError ? error.message : 'unknown'
    }
    this.log.warn('a message of the center cannot be read', { reason })
    // 一份损坏的拒收确认后若再处理更大的确认，早先的审批就可能永远悬空。
    if (this.accepted) this.end(lost('an invalid message interrupted the connection'))
    return undefined
  }

  private received(m: CenterToEdge): void {
    if (this.accepted) {
      this.events.message(m)
    } else if (m.type === 'hello_ok') {
      this.accepted = true
      this.cancelTimer()
      this.watch()
      this.events.accepted()
    } else if (m.type === 'hello_rejected') {
      this.end(rejection(m))
    } else {
      this.log.warn('a message before the answer to the hello is ignored', { type: m.type })
    }
  }

  /** 到该断的时候看一眼，中间来过东西就接着等 */
  private watch(): void {
    const left = SILENCE_MS - (this.clock.monotonic() - this.heardAt)
    if (left > 0) this.cancelTimer = this.clock.after(left, () => this.watch())
    else this.end(lost(`nothing was heard from ${this.host} for 30 seconds`))
  }
}

export function createConnection(cfg: {
  config: EdgeConfig
  edgeVersion: string
  clock: Clock
  log: Logger
}): Connection {
  const { config, clock, log } = cfg
  const url = config.serverUrl + PATH
  const hello: Hello = {
    type: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    edgeVersion: cfg.edgeVersion,
    machineId: config.machineId,
    credential: config.credential,
  }
  const backoff = createBackoff()
  let events: LinkEvents
  let state: LinkState = 'connecting'
  let problem: string | undefined
  let line: Line | undefined
  /** 最近的一条，断了也还在：它的 TCP 可能还没关完 */
  let last: Line | undefined
  /** 从什么时候起在线。`online` 说过了、`offline` 还没说，才有 */
  let onlineSince: number | undefined
  let cancelRetry = () => {}
  let stopping: Promise<void> | undefined
  /** 上次在线以来，每种原因什么时候记的日志，之后又有几次 */
  const reported = new Map<string, { at: number; times: number }>()

  function tell(event: keyof LinkEvents, run: () => void): void {
    try {
      run()
    } catch (error) {
      log.error('the handler of a connection event failed', { event, code: codeOf(error) })
    }
  }

  function enter(next: LinkState): void {
    if (state === next) return
    state = next
    tell('state', () => events.state(next))
  }

  function sayOffline(): void {
    if (onlineSince === undefined) return
    onlineSince = undefined
    tell('offline', () => events.offline())
  }

  function report(ending: Ending): void {
    const now = clock.monotonic()
    const before = reported.get(ending.problem)
    const times = (before?.times ?? 0) + 1
    if (ending.state === state && before && now - before.at < REPEAT_LOG_MS) {
      before.times = times
      return
    }
    reported.set(ending.problem, { at: now, times: 0 })
    log.warn('not connected to the center', { ...ending, times })
  }

  function connect(): void {
    const source = Symbol()
    const mine = new Line(url, hello, clock, log, {
      accepted() {
        problem = undefined
        reported.clear()
        log.info('connected to the center', { state: 'online', host: new URL(url).host })
        enter('online')
        if (line !== mine) return // 刚才在 `state` 里停下了
        onlineSince = clock.monotonic()
        tell('online', () => events.online(source))
      },
      message: (m) => tell('message', () => events.message(m, source)),
      ended(ending) {
        line = undefined
        if (onlineSince !== undefined && clock.monotonic() - onlineSince >= STEADY_MS) {
          backoff.reset()
        }
        // 先排好下一次，下面的函数里可能会停下
        if (ending.state !== 'revoked') {
          const ms = ending.state === 'connecting' ? backoff.next() : LONG_WAIT_MS
          cancelRetry = clock.after(ms, connect)
        }
        problem = ending.problem
        report(ending)
        enter(ending.state)
        sayOffline()
      },
    })
    line = last = mine
  }

  function stop(): Promise<void> {
    if (stopping) return stopping
    cancelRetry()
    // 先记下：下面叫到的函数里可能又来停一次
    stopping = last?.close() ?? Promise.resolve()
    line = undefined
    if (state === 'online') {
      log.info('disconnected from the center')
      enter('connecting')
    }
    sayOffline()
    return stopping
  }

  return {
    get state() {
      return state
    },
    get problem() {
      return problem
    },
    send: (m) => line?.send(m) ?? false,
    get buffered() {
      return line?.buffered ?? 0
    },
    drained: () => line?.written ?? Promise.resolve(),
    start(handlers) {
      if (stopping) return
      events = handlers
      connect()
    },
    stop,
  }
}
