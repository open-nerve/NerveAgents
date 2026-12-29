// 脚本化的假中心：真的 HTTP 和 WebSocket，怎么应答每一步都由测试决定
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { expect, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import type { CenterToEdge, EdgeToCenter } from '@nerveagents/protocol'
import { parseCenterToEdge, parseEdgeToCenter } from '@nerveagents/protocol/validate'
import type { Fields, Logger } from '../../src/log.js'

type Sent<T extends EdgeToCenter['type']> = Extract<EdgeToCenter, { type: T }>

/** 等一件很快就会发生的事。机器忙的时候也可能要几秒 */
export const soon = { timeout: 10_000, interval: 5 }

const centers: { stop(): Promise<void> }[] = []

export async function cleanup(): Promise<void> {
  for (const center of centers.splice(0)) await center.stop()
}

/** 一条建好了的 WebSocket，中心这一头 */
export class Peer {
  /** 收到的每一条，都合协议 */
  readonly received: EdgeToCenter[] = []
  /** 收到的里面不合协议的。`cleanup` 会检查 */
  readonly invalid: string[] = []
  /** 对方的关闭代码，断了才有 */
  closed: number | undefined

  constructor(
    readonly ws: WebSocket,
    /** 底下的 TCP 连接，用来直接写字节、暂停接收 */
    readonly socket: Socket,
  ) {
    ws.on('message', (data) => {
      try {
        this.received.push(parseEdgeToCenter(data.toString()))
      } catch (error) {
        this.invalid.push(String(error))
      }
    })
    ws.on('close', (code) => (this.closed = code))
    ws.on('error', () => {})
  }

  /** 等到收到过这种消息，返回最近一条 */
  heard<T extends EdgeToCenter['type']>(type: T): Promise<Sent<T>> {
    return vi.waitFor(() => {
      const found = this.received.findLast((m) => m.type === type)
      if (!found) throw new Error(`no ${type}`)
      return found as Sent<T>
    }, soon)
  }

  send(m: CenterToEdge): void {
    const text = JSON.stringify(m)
    parseCenterToEdge(text)
    this.ws.send(text)
  }

  /** 连声招呼都不打就断 */
  cut(): void {
    this.socket.destroy()
  }

  /** 等到断了，返回对方的关闭代码 */
  async ended(): Promise<number> {
    await vi.waitFor(() => expect(this.closed).toBeDefined(), soon)
    return this.closed!
  }
}

/** 边缘发来的连接请求，还没有答复 */
export interface Call {
  readonly request: IncomingMessage
  readonly socket: Socket
  upgrade(): Peer
  /** 答一个普通的 HTTP 状态 */
  refuse(status: number, headers?: Record<string, string>): void
}

export async function startCenter() {
  const sockets = new Set<Socket>()
  const peers: Peer[] = []
  const calls: Call[] = []
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true })
  const server = createServer()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
  })
  server.on('upgrade', (request, stream, head) => {
    const socket = stream as Socket
    calls.push({
      request,
      socket,
      upgrade() {
        let peer: Peer | undefined
        wss.handleUpgrade(request, socket, head, (ws) => (peer = new Peer(ws, socket)))
        peers.push(peer!)
        return peer!
      },
      refuse(status, headers = {}) {
        const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`)
        socket.end(`HTTP/1.1 ${status} No\r\n${lines.join('')}Content-Length: 0\r\n\r\n`)
      },
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  /** 下一个连接请求 */
  const next = () =>
    vi.waitFor(() => {
      const call = calls.shift()
      if (!call) throw new Error('nobody has called')
      return call
    }, soon)
  const center = {
    url: `http://127.0.0.1:${port}`,
    next,
    /** 接下一个连接，收了 `hello`，还没答 */
    async greeted(): Promise<Peer> {
      const peer = (await next()).upgrade()
      await peer.heard('hello')
      return peer
    },
    /** 接下一个连接，握手通过 */
    async online(): Promise<Peer> {
      const peer = await center.greeted()
      peer.send({ type: 'hello_ok', serverVersion: '1.2.3' })
      return peer
    },
    /** 断开全部连接，不再监听 */
    async stop(): Promise<void> {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await closed
      expect(peers.flatMap((peer) => peer.invalid)).toEqual([])
    },
  }
  centers.push(center)
  return center
}

/** 这个进程从现在起往外建的 TCP 连接 */
export function watchSockets() {
  const all: Socket[] = []
  const add = (message: unknown) => void all.push((message as { socket: Socket }).socket)
  subscribe('net.client.socket', add)
  return {
    all,
    open: () => all.filter((socket) => !socket.destroyed),
    stop: () => unsubscribe('net.client.socket', add),
  }
}

/** 记在内存里的日志 */
export function memoryLog() {
  const lines: { level: string; message: string; fields: Fields }[] = []
  const write =
    (level: string) =>
    (message: string, fields: Fields = {}) =>
      void lines.push({ level, message, fields })
  const log: Logger = { info: write('info'), warn: write('warn'), error: write('error') }
  return { log, lines }
}
