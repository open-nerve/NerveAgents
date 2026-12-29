// 夹在边缘程序和中心之间：照原样转发，记下经过了什么，在指定的消息那里断开
import { createServer, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { CenterToEdge, EdgeToCenter } from '@nerveagents/protocol'
import { parseCenterToEdge, parseEdgeToCenter } from '@nerveagents/protocol/validate'

export type From = 'edge' | 'center'
type TypeFrom<F extends From> = (F extends 'edge' ? EdgeToCenter : CenterToEdge)['type']

export interface Proxy {
  /** 边缘程序的 `serverUrl` */
  url: string
  /** 断开，之后也连不上，直到 `restore` */
  cut(): void
  restore(): void
  /** 不断开，也不再传任何东西，直到 `restore` */
  freeze(): void
  /** 下一条这种消息到达之前断开，返回时已经断了 */
  cutBefore<F extends From>(from: F, type: TypeFrom<F>): Promise<void>
  /** 对方收到下一条这种消息之后马上断开 */
  cutAfter<F extends From>(from: F, type: TypeFrom<F>): Promise<void>
  /** 下一条这种消息送两遍 */
  repeatNext<F extends From>(from: F, type: TypeFrom<F>): void
  /** 送到了几条这种消息 */
  passed<F extends From>(from: F, type: TypeFrom<F>): number
  /** 经过了什么：时间、方向和种类，没有内容 */
  trace(): string
  close(): Promise<void>
}

interface Rule {
  from: From
  type: string
  act: 'cutBefore' | 'cutAfter' | 'repeat'
  done(): void
}

/** 一条连接的两头 */
interface Pair {
  edge: WebSocket
  center: WebSocket
  /** 正要断开：后面的都不再传，对方答了我们的 ping 就叫它 */
  ending?: () => void
}

const opposite = { edge: 'center', center: 'edge' } as const
const parse = { edge: parseEdgeToCenter, center: parseCenterToEdge }
/** 我们自己的 ping，不往另一头传 */
const OURS = 'proxy'

/** `fault` 在经过的消息不合定义时叫到 */
export async function startProxy(centerUrl: string, fault: (error: Error) => void): Promise<Proxy> {
  const lines: string[] = []
  const counts = new Map<string, number>()
  const rules: Rule[] = []
  const pairs = new Set<Pair>()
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
    if (state === 'cut') return void socket.destroy()
    const center = new WebSocket(centerUrl + request.url, {
      autoPong: false,
      perMessageDeflate: false,
    })
    center.on('error', () => socket.destroy())
    socket.on('close', () => center.terminate())
    center.on('open', () => {
      if (state === 'cut') return void socket.destroy()
      sockets.handleUpgrade(request, socket, head, (edge) => join({ edge, center }))
    })
  }

  function join(pair: Pair): void {
    pairs.add(pair)
    note('connected')
    for (const from of ['edge', 'center'] as const) {
      const to = pair[opposite[from]]
      pair[from]
        .on('message', (data) => pass(pair, from, data))
        .on('ping', (data) => pair.ending ?? to.ping(data))
        .on('pong', (data) => {
          if (data.toString() === OURS) pair.ending?.()
          else if (!pair.ending) to.pong(data)
        })
        .on('error', () => {})
        .on('close', (code, reason) => {
          if (pairs.delete(pair)) note(`closed by the ${from} (${code})`)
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
    let type = 'invalid'
    try {
      type = parse[from](text).type
    } catch (error) {
      fault(new Error(`a message of the ${from}: ${(error as Error).message}`))
    }
    const at = rules.findIndex((rule) => rule.from === from && rule.type === type)
    const [rule] = at < 0 ? [] : rules.splice(at, 1)
    const what = `${from} → ${opposite[from]}  ${type}`
    if (rule?.act === 'cutBefore') {
      note(`${what}, not delivered`)
      cut()
      return rule.done()
    }
    const to = pair[opposite[from]]
    for (let times = rule?.act === 'repeat' ? 2 : 1; times > 0; times--) {
      to.send(text)
      note(what)
      counts.set(`${from} ${type}`, (counts.get(`${from} ${type}`) ?? 0) + 1)
    }
    if (rule?.act !== 'cutAfter') return
    // 对方按次序读，答了这个 ping 就是前面的都收到了
    pair.ending = () => {
      cut()
      rule.done()
    }
    to.once('close', pair.ending).ping(OURS)
  }

  function cut(): void {
    leave('cut')
    for (const { edge, center } of pairs) {
      edge.terminate()
      center.terminate()
    }
    pairs.clear()
  }

  function leave(next: typeof state): void {
    if (state === next) return
    state = next
    note(`--- ${next}`)
    thaw()
  }

  const on = (from: From, type: string, act: Rule['act']) =>
    new Promise<void>((done) => rules.push({ from, type, act, done }))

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
    cutBefore: (from, type) => on(from, type, 'cutBefore'),
    cutAfter: (from, type) => on(from, type, 'cutAfter'),
    repeatNext: (from, type) => void on(from, type, 'repeat'),
    passed: (from, type) => counts.get(`${from} ${type}`) ?? 0,
    trace: () => lines.join('\n'),
    async close() {
      cut()
      http.close()
      await once(http, 'close')
    },
  }
}
