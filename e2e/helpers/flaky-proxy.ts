// 夹在边缘程序和中心之间：照原样转发，记下经过了什么，在指定的消息那里断开
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { CenterToEdge, EdgeToCenter } from '@nerveagents/protocol'
import { parseCenterToEdge, parseEdgeToCenter } from '@nerveagents/protocol/validate'

export type From = 'edge' | 'center'
type MessageFrom<F extends From> = F extends 'edge' ? EdgeToCenter : CenterToEdge
type TypeFrom<F extends From> = MessageFrom<F>['type']
type Upload = Extract<EdgeToCenter, { type: 'records' | 'command_result' | 'commands_state' }>

// 回看详情和原始引用都不能进代理的历史。只有转发和指定故障回调临时接触原包。
type Stored<T> = T extends {
  type: 'tool_detail_read' | 'tool_detail_result' | 'tool_detail_cancel'
}
  ? Pick<T, Extract<keyof T, 'type' | 'requestId' | 'ok' | 'reason'>> & { bytes: number }
  : T extends { type: 'hello' }
    ? {
        type: 'hello'
        protocolVersion: number
        edgeVersion: string
        machineId: string
        matches(value: string): boolean
      }
    : T

// 即使整个握手断言失败也不能把凭证带到错误报告。只在内存中比较摘要。
const digest = (value: string) => createHash('sha256').update(value).digest()
const compare = (hash: Buffer) => (value: string) => hash.equals(digest(value))

type Log = Stored<CenterToEdge | EdgeToCenter>
function entry(message: CenterToEdge | EdgeToCenter, text: string): Log {
  const { type } = message
  if (type === 'hello') {
    const { machineId, protocolVersion, edgeVersion } = message
    return {
      type,
      machineId,
      protocolVersion,
      edgeVersion,
      matches: compare(digest(message.credential)),
    }
  }
  if (type === 'tool_detail_read' || type === 'tool_detail_cancel')
    return { type, requestId: message.requestId, bytes: Buffer.byteLength(text) }
  if (type === 'tool_detail_result') {
    const { requestId, ok, reason } = message
    return { type, requestId, ok, ...(reason && { reason }), bytes: Buffer.byteLength(text) }
  }
  return message
}

type Transfer = {
  line: number
  sessionId: string
  type: 'records' | 'records_ack'
  through: number
}

export interface Proxy {
  /** 仅记每条物理连接上的批尾与确认，断线前未确认的批次不挪到下一条连接。 */
  readonly transfers: readonly Transfer[]
  /** 边缘程序的 `serverUrl` */
  url: string
  /** 断开，之后也连不上，直到 `restore` */
  cut(): void
  restore(): void
  /** 不断开，也不再传任何东西，直到 `restore` */
  freeze(): void
  /** 下一条这种消息到达之前断开，返回时已经断了 */
  cutBefore<F extends From>(from: F, type: TypeFrom<F>, when?: Rule['match']): Promise<void>
  /** 对方收到下一条这种消息之后马上断开 */
  cutAfter<F extends From>(from: F, type: TypeFrom<F>, when?: Rule['match']): Promise<void>
  /** 下一条这种消息送两遍，紧接着；写了 `before` 就等到对方的这种消息要交出去之前 */
  repeatNext(from: 'center', type: TypeFrom<'center'>, before?: TypeFrom<'edge'>): void
  repeatNext(from: 'edge', type: TypeFrom<'edge'>, before?: TypeFrom<'center'>): void
  /** 下一次派活的结果即将发往中心时，把这条派活指令再发一次 */
  repeatPrompt(): void
  /** 旧连接的回执迟到，在新连接的同类回执前补送。 */
  replayBeforeNext(
    message: Extract<EdgeToCenter | CenterToEdge, { type: 'records_ack' | 'command_result' }>,
  ): void
  /** 损坏下一批的首条后立刻补送余下的高序号记录，返回被损坏的物理连接编号。 */
  damageNextBatch(): Promise<number>
  /** 下一条这种消息改过再送 */
  changeNext<F extends From, T extends TypeFrom<F>>(
    from: F,
    type: T,
    change: (message: Extract<MessageFrom<F>, { type: T }>) => object,
  ): void
  /** 交出去了的这种消息，按先后 */
  passed<F extends From, T extends TypeFrom<F>>(from: F, type: T): Extract<Log, { type: T }>[]
  /** 记录、指令结果和对账的先后，不含握手 */
  readonly uploads: readonly Upload[]
  /** 这一边要停了：到 `back` 之前，断开是应该的。停的是中心的话，连不上也是 */
  leaving(from: From): void
  back(from: From): void
  /** 既不是我们断的、也不是因为有一边停了的断开，按先后 */
  readonly ends: string[]
  /** 安排了、还没有等到那条消息的 */
  waiting(): string[]
  /** 经过了什么：时间、方向和种类，没有内容 */
  trace(): string
  close(): Promise<void>
}

/** 等着下一条这种消息。`before` 和 `after` 在它交出去的前后做，`before` 返回 false 就不交了 */
interface Rule {
  from: From
  type: string
  match?(message: CenterToEdge | EdgeToCenter): boolean
  before?(to: WebSocket, message: CenterToEdge | EdgeToCenter, line: number): boolean | void
  after?(pair: Pair, to: WebSocket, text: string, message: CenterToEdge | EdgeToCenter): void
  /** 真正送出去的 */
  change?(message: object): object
}

/** 一条连接的两头 */
interface Pair {
  line: number
  edge: WebSocket
  center: WebSocket
  /** 正要断开：后面的都不再传，对方答了我们的 ping 就叫它 */
  ending?: () => void
  /** 已经在停的旧连接，或停机期间才连上的 */
  excused: 'old' | 'new' | false
}

const opposite = { edge: 'center', center: 'edge' } as const
const arrow = (from: From) => `${from} → ${opposite[from]}`
const parse = { edge: parseEdgeToCenter, center: parseCenterToEdge }
/** 我们自己的 ping，不往另一头传 */
const OURS = 'proxy'

/** 等 `start` 里的事发生，最多 30 秒 */
function soon(what: string, start: (done: () => void) => void): Promise<void> {
  const happened = new Promise<void>((resolve, reject) => {
    const tooLate = () => reject(new Error(`no ${what} within 30 seconds`))
    const timer = setTimeout(tooLate, 30_000).unref()
    start(() => {
      clearTimeout(timer)
      resolve()
    })
  })
  happened.catch(() => {}) // 测试在这之前就没通过的话，没有人在等
  return happened
}

/** `fault` 在经过的消息不合定义时叫到 */
export async function startProxy(centerUrl: string, fault: (error: Error) => void): Promise<Proxy> {
  const transfers: Transfer[] = []
  let line = 0
  const lines: string[] = []
  const messages: Record<From, Log[]> = { edge: [], center: [] }
  const rules: Rule[] = []
  const pairs = new Set<Pair>()
  const ends: string[] = []
  const away = new Set<From>()
  let state: 'open' | 'cut' | 'frozen' = 'open'
  let thawed = Promise.resolve()
  let thaw = () => {}

  const http = createServer()
  const sockets = new WebSocketServer({ noServer: true, autoPong: false })
  http.on('upgrade', (request, socket, head) => void accept(request, socket, head))
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')

  function note(text: string): void {
    lines.push(`${new Date().toISOString().slice(11)}  ${text}`)
  }

  async function accept(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => {}) // 接着就是 close
    await thawed
    // 等着的时候，边缘程序可能已经没了
    if (state === 'cut' || !socket.readable) return void socket.destroy()
    const wasAway = away.has('center')
    const center = new WebSocket(centerUrl + request.url, {
      autoPong: false,
      perMessageDeflate: false,
    })
    center.on('error', () => {
      const isOurs = state === 'cut' || !socket.readable
      if (!isOurs && !wasAway && !away.has('center')) ends.push('refused by the center')
      socket.destroy()
    })
    socket.on('close', () => center.terminate())
    center.on('open', () => {
      if (state === 'cut') return void socket.destroy()
      sockets.handleUpgrade(request, socket, head, (edge) =>
        join({ line: ++line, edge, center, excused: away.size > 0 ? 'new' : false }),
      )
    })
  }

  function join(pair: Pair): void {
    pairs.add(pair)
    note('connected')
    for (const from of ['edge', 'center'] as const) {
      const to = pair[opposite[from]]
      pair[from]
        .on('message', (data, isBinary) => {
          // 发成二进制的，两边都不认
          if (isBinary) return fault(new Error(`a message of the ${from} is binary`))
          pass(pair, from, data)
        })
        .on('ping', (data) => pair.ending ?? to.ping(data))
        .on('pong', (data) => {
          if (data.toString() === OURS) pair.ending?.()
          else if (!pair.ending) to.pong(data)
        })
        .on('error', () => {})
        .on('close', (code, reason) => {
          if (pairs.delete(pair)) {
            note(`closed by the ${from} (${code})`)
            if (!pair.excused) ends.push(`closed by the ${from} (${code})`)
          }
          // 1005 和 1006 是没说代号、没说就断了，不能照着发
          if (code === 1006) to.terminate()
          else if (code === 1005) to.close()
          else to.close(code, reason)
        })
    }
  }

  function pass(pair: Pair, from: From, data: RawData): void {
    if (pair.ending) return
    const text = (data as Buffer).toString()
    let message
    try {
      message = parse[from](text)
    } catch (error) {
      return fault(new Error(`a message of the ${from}: ${(error as Error).message}`))
    }
    const { type } = message
    const at = rules.findIndex(
      (rule) => rule.from === from && rule.type === type && (!rule.match || rule.match(message)),
    )
    const [rule] = at < 0 ? [] : rules.splice(at, 1)
    const to = pair[opposite[from]]
    if (rule?.before?.(to, message, pair.line) === false)
      return note(`${arrow(from)}  ${type}, not delivered`)
    note(`${arrow(from)}  ${type}`)
    if (type === 'records' || type === 'records_ack')
      transfers.push({
        line: pair.line,
        type,
        sessionId: message.sessionId,
        through: type === 'records' ? message.records.at(-1)!.seq : message.ackedSeq,
      })
    messages[from].push(entry(message, text))
    to.send(rule?.change ? JSON.stringify(rule.change(message)) : text)
    rule?.after?.(pair, to, text, message)
  }

  function cut(): void {
    leave('cut')
    for (const pair of pairs) {
      pair.ending = () => {} // 已经断了，后面的 `close` 不能再断一次
      pair.edge.terminate()
      pair.center.terminate()
    }
    pairs.clear()
  }

  function leave(next: typeof state): void {
    if (state === next) return
    state = next
    note(`--- ${next}`)
    thaw()
  }

  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    cut,
    restore() {
      leave('open')
      for (const { edge, center } of pairs) {
        edge.resume()
        center.resume()
      }
    },
    freeze() {
      leave('frozen')
      thawed = new Promise((resolve) => (thaw = resolve))
      for (const { edge, center } of pairs) {
        edge.pause()
        center.pause()
      }
    },
    cutBefore: (from, type, match = () => true) =>
      soon(`${type} from the ${from}`, (done) => {
        const before = () => {
          cut()
          done()
          return false
        }
        rules.push({ from, type, match, before })
      }),
    cutAfter: (from, type, match = () => true) =>
      soon(`${type} from the ${from}`, (done) => {
        // 对方按次序读，答了这个 ping 就是前面的都收到了
        const after = (pair: Pair, to: WebSocket) => {
          pair.ending = () => {
            cut()
            done()
          }
          to.once('close', () => pair.ending?.()).ping(OURS)
        }
        rules.push({ from, type, match, after })
      }),
    repeatNext(from: From, type: string, before?: string) {
      const again = (to: WebSocket, text: string) => {
        note(`${arrow(from)}  ${type}, again`)
        to.send(text)
      }
      rules.push({
        ...{ from, type },
        after(pair, to, text) {
          if (before === undefined) return again(to, text)
          rules.push({ from: opposite[from], type: before, before: () => again(to, text) })
        },
      })
    },
    replayBeforeNext(message) {
      const type = message.type
      const from = type === 'records_ack' ? 'center' : 'edge'
      rules.push({
        from,
        type,
        before(to) {
          note(`${arrow(from)}  ${type}, delayed`)
          to.send(JSON.stringify(message))
        },
      })
    },
    repeatPrompt() {
      rules.push({
        from: 'center',
        type: 'command',
        match: (m) => m.type === 'command' && m.kind === 'prompt',
        after(_pair, to, text, message) {
          if (message.type !== 'command') throw new Error('expected a command')
          rules.push({
            from: 'edge',
            type: 'command_result',
            match: (m) => m.type === 'command_result' && m.commandId === message.commandId,
            before() {
              note('center -> edge  prompt, again')
              to.send(text)
            },
          })
        },
      })
    },
    async damageNextBatch() {
      let damaged = 0
      await soon('records from the edge', (done) =>
        rules.push({
          from: 'edge',
          type: 'records',
          before(to, message, line) {
            if (message.type !== 'records' || message.records.length < 2)
              return fault(new Error('expected multiple records after the cut'))
            damaged = line
            to.send(JSON.stringify({ ...message, records: [{ seq: message.records[0]!.seq }] }))
            to.send(JSON.stringify({ ...message, records: message.records.slice(1) }))
            note('bad first record, then the rest')
            done()
            return false
          },
        }),
      )
      return damaged
    },
    changeNext: (from, type, change) =>
      void rules.push({ from, type, change: change as (message: object) => object }),
    passed: <F extends From, T extends TypeFrom<F>>(from: F, type: T) =>
      messages[from].filter((m): m is Extract<Log, { type: T }> => m.type === type),
    get uploads() {
      return messages.edge.filter(
        (m): m is Upload =>
          m.type === 'records' || m.type === 'command_result' || m.type === 'commands_state',
      )
    },
    leaving(from) {
      away.add(from)
      // 冻结的旧连接要等解冻后才读到关闭，那个时候另一头可能已经起来了。
      for (const pair of pairs) pair.excused = 'old'
    },
    back(from) {
      away.delete(from)
      // 刚起来的中心可能已经接到了新连接，之后它再断开就要算了。
      if (away.size === 0) {
        for (const pair of pairs) {
          if (
            pair.excused === 'new' &&
            pair.edge.readyState === WebSocket.OPEN &&
            pair.center.readyState === WebSocket.OPEN
          ) {
            pair.excused = false
          }
        }
      }
    },
    transfers,
    ends,
    waiting: () => rules.map(({ from, type }) => `${type} from the ${from}`),
    trace: () => lines.join('\n'),
    async close() {
      cut()
      http.close()
      await once(http, 'close')
    },
  }
}
