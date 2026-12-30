import { Socket } from 'node:net'
import tls from 'node:tls'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { PROTOCOL_VERSION, type CenterToEdge, type EdgeToCenter } from '@nerveagents/protocol'
import type { EdgeConfig } from '../../src/config/config.js'
import { CLOSE_REPLACED, createConnection, type LinkEvents } from '../../src/link/connection.js'
import { manualClock } from '../session/helpers.js'
import { cleanup, memoryLog, soon, startCenter, watchSockets, type Peer } from './helpers.js'

const CREDENTIAL = 'the-credential-nobody-may-see'
/** 中心说的话，哪里都不能出现 */
const WORDS = 'what-the-center-says'
const MINUTE = 60_000
const LIMIT = 4 * 1024 * 1024

let center: Awaited<ReturnType<typeof startCenter>>
let sockets: ReturnType<typeof watchSockets>
const started: { stop(): Promise<void>; said: unknown[] }[] = []

beforeEach(async () => {
  center = await startCenter()
  sockets = watchSockets()
  // 等的时间取最短的那一头：1 秒变成 500 毫秒
  vi.spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(async () => {
  const all = started.splice(0)
  for (const { stop } of all) await stop()
  sockets.stop()
  await cleanup()
  vi.restoreAllMocks()
  for (const secret of [CREDENTIAL, WORDS]) {
    expect(JSON.stringify(all.map(({ said }) => said))).not.toContain(secret)
  }
})

const ack = (ackedSeq: number): CenterToEdge => ({ type: 'records_ack', sessionId: 's', ackedSeq })
const title = (text: string): EdgeToCenter => ({
  type: 'session_info',
  sessionId: 's',
  title: text,
})

function create(over: Partial<EdgeConfig> = {}, handlers: Partial<LinkEvents> = {}) {
  const clock = manualClock()
  const { log, lines } = memoryLog()
  const connection = createConnection({
    config: {
      home: '/nowhere',
      serverUrl: center.url,
      machineId: 'm1',
      credential: CREDENTIAL,
      allowedRoots: ['~'],
      insecure: true,
      idleMinutes: 10,
      codex: {},
      ...over,
    },
    edgeVersion: '0.1.0',
    clock,
    log,
  })
  /** 交出来的一切，按先后 */
  const events: unknown[] = []
  const problems: (string | undefined)[] = []
  const begin = () =>
    connection.start({
      online(source) {
        events.push('online')
        handlers.online?.(source)
      },
      message(m, source) {
        events.push(m)
        handlers.message?.(m, source)
      },
      offline() {
        events.push('offline')
        problems.push(connection.problem)
        handlers.offline?.()
      },
      state(state) {
        events.push(`state ${state}`)
        problems.push(connection.problem)
        handlers.state?.(state)
      },
    })
  started.push({
    said: [lines, problems],
    stop() {
      const stopped = connection.stop()
      // 测试没过时，中心可能停在不读的状态，不等它
      clock.advance(2000)
      return stopped
    },
  })
  const messages = () => events.filter((event) => typeof event === 'object')
  return {
    connection,
    begin,
    clock,
    lines,
    events,
    messages,
    /** 等到交出过这个 */
    until: (event: unknown) => vi.waitFor(() => expect(events).toContainEqual(event), soon),
    /** 等到这次断了，正等着 `ms` 之后再连 */
    waiting: (ms: number) => vi.waitFor(() => expect(clock.armed(ms)).toBe(1), soon),
    async goOnline(): Promise<Peer> {
      const before = events.filter((event) => event === 'online').length
      const peer = await center.online()
      await vi.waitFor(
        () => expect(events.filter((event) => event === 'online')).toHaveLength(before + 1),
        soon,
      )
      return peer
    },
  }
}

function start(...args: Parameters<typeof create>) {
  const created = create(...args)
  created.begin()
  return created
}

/** 返回的函数等到边缘从现在起又读到了 `bytes` 个字节 */
function reading(socket: Socket, bytes: number) {
  const expected = socket.bytesRead + bytes
  return () => vi.waitFor(() => expect(socket.bytesRead).toBe(expected), soon)
}

/** 一条文字消息的整个帧，中心发出的不加掩码 */
function frame(text: string): Buffer {
  const payload = Buffer.from(text)
  const header = Buffer.from([0x81, 126, 0, 0])
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, payload])
}

/** 正好这么多字节的消息 */
const padded = (m: CenterToEdge, bytes: number) => JSON.stringify(m).padEnd(bytes, ' ')

describe('the handshake', () => {
  it('goes to the path below that of the center, without compression', async () => {
    start({ serverUrl: `${center.url}/some/path` })
    const { request } = await center.next()
    expect(request.url).toBe('/some/path/api/edge/ws')
    expect(request.headers['sec-websocket-extensions']).toBeUndefined()
    // 路过的代理会把网址和请求头记进日志
    expect(JSON.stringify([request.url, request.rawHeaders])).not.toContain(CREDENTIAL)
  })

  it('reconnects without leaking the hello if the first send throws', async () => {
    const { clock, waiting, goOnline, events } = start()
    const call = await center.next()
    vi.spyOn(WebSocket.prototype, 'send').mockImplementationOnce(() => {
      throw new Error(WORDS)
    })
    const peer = call.upgrade()
    await waiting(500)
    expect(await peer.ended()).toBe(1006)
    expect(events).toEqual([])
    clock.advance(500)
    await goOnline()
  })

  it('begins with the hello, and is over with the answer', async () => {
    const { connection, events, until } = start()
    expect(connection.state).toBe('connecting')
    const peer = await center.greeted()
    expect(peer.received).toEqual([
      {
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        edgeVersion: '0.1.0',
        machineId: 'm1',
        credential: CREDENTIAL,
      },
    ])
    expect(connection.send(title('early'))).toBe(false)
    expect(events).toEqual([])

    peer.send({ type: 'hello_ok', serverVersion: '1.2.3' })
    await until('online')
    expect(events).toEqual(['state online', 'online'])
    expect(connection.state).toBe('online')
    expect(connection.problem).toBeUndefined()
    expect(connection.send(title('first'))).toBe(true)
    expect(await peer.heard('session_info')).toEqual(title('first'))
    expect(peer.received).toHaveLength(2)
  })

  it('takes a message that comes in one packet with the upgrade', async () => {
    const { events, until } = start()
    const call = await center.next()
    call.socket.cork()
    call.upgrade().send({ type: 'hello_ok', serverVersion: '1.2.3' })
    call.socket.uncork()
    await until('online')
    expect(events).toEqual(['state online', 'online'])
  })

  it('protocol mismatch: needs an upgrade, and asks again every 5 minutes', async () => {
    const { connection, clock, events, waiting, goOnline } = start()
    for (let round = 1; round <= 3; round++) {
      const peer = await center.greeted()
      peer.send({
        type: 'hello_rejected',
        reason: 'protocol_mismatch',
        requiredProtocolVersion: 7,
        message: WORDS,
      })
      await waiting(5 * MINUTE)
      await peer.ended()
      expect(connection.state).toBe('needs_upgrade')
      expect(connection.problem).toMatch(/protocol version 7.*install/)
      expect(events).toEqual(['state needs_upgrade'])
      clock.advance(5 * MINUTE - 1)
      expect(sockets.all).toHaveLength(round)
      clock.advance(1)
      expect(sockets.all).toHaveLength(round + 1)
    }
    await goOnline()
    expect(events).toEqual(['state needs_upgrade', 'state online', 'online'])
  })

  it('credential not valid: is revoked, and never tries again', async () => {
    const { connection, clock, events, until } = start()
    const peer = await center.greeted()
    peer.send({ type: 'hello_rejected', reason: 'credential_invalid', message: WORDS })
    await until('state revoked')
    await peer.ended()
    expect(connection.state).toBe('revoked')
    expect(connection.problem).toMatch(/credential.*add the machine again/)
    expect(clock.pending()).toBe(0)
    clock.advance(60 * MINUTE)
    expect(sockets.all).toHaveLength(1)
    expect(events).toEqual(['state revoked'])
  })

  // 只有中心明确说了凭证无效才停下，否则数据库出一次错，所有机器都要重新接入
  it.each<[string, (peer: Peer) => void]>([
    ['cut', (peer) => peer.cut()],
    ['closed', (peer) => peer.ws.close(1008, 'credential_invalid')],
  ])('%s without an answer: tries again', async (_, end) => {
    const { connection, clock, events, waiting, goOnline } = start()
    end(await center.greeted())
    await waiting(500)
    expect(connection.state).toBe('connecting')
    expect(connection.problem).toMatch(/without accepting this machine.*log of the center/)
    expect(events).toEqual([])
    clock.advance(500)
    await goOnline()
    expect(connection.problem).toBeUndefined()
  })

  it.each([
    [404, /HTTP status 404.*serverUrl/],
    [200, /HTTP status 200.*serverUrl/],
    [502, /HTTP status 502.*not running/],
  ])('HTTP status %d: tries again', async (status, problem) => {
    const { connection, clock, waiting, goOnline } = start()
    ;(await center.next()).refuse(status, { 'X-Said': WORDS })
    await waiting(500)
    expect(connection.state).toBe('connecting')
    expect(connection.problem).toMatch(problem)
    clock.advance(500)
    await goOnline()
  })

  it('does not follow a redirect', async () => {
    const { connection, waiting } = start()
    const elsewhere = await startCenter()
    ;(await center.next()).refuse(307, { Location: `${elsewhere.url}/${WORDS}` })
    await waiting(500)
    expect(connection.problem).toMatch(/HTTP status 307.*redirect/)
    expect(sockets.all).toHaveLength(1)
  })

  it.each<[string, () => string, RegExp]>([
    ['nobody listens', () => 'http://127.0.0.1:1', /127\.0\.0\.1:1 .*ECONNREFUSED.*running/],
    ['no TLS on the other side', () => center.url.replace('http', 'https'), /127\.0\.0\.1:.*https/],
  ])('%s: says so, and tries again', async (_, serverUrl, problem) => {
    const { connection, waiting } = start({ serverUrl: serverUrl() })
    await waiting(500)
    expect(connection.problem).toMatch(problem)
  })

  it.each([
    ['DEPTH_ZERO_SELF_SIGNED_CERT', /not trusted.*NODE_EXTRA_CA_CERTS/],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', /not trusted.*NODE_EXTRA_CA_CERTS/],
    ['ERR_SSL_CERTIFICATE_VERIFY_FAILED', /not trusted.*NODE_EXTRA_CA_CERTS/],
    ['ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE', /center rejected.*certificate/],
    ['CERT_HAS_EXPIRED', /has expired.*clock/],
    ['CERT_NOT_YET_VALID', /not valid yet.*clock/],
    ['ERR_TLS_CERT_ALTNAME_INVALID', /another host name.*serverUrl/],
  ])('a certificate that is refused with %s: says what helps', async (code, problem) => {
    vi.spyOn(tls, 'connect').mockImplementation(() => {
      const socket = new tls.TLSSocket(new Socket())
      setImmediate(() => socket.destroy(Object.assign(new Error(WORDS), { code })))
      return socket
    })
    const { connection, waiting } = start({ serverUrl: 'https://center.example' })
    await waiting(500)
    expect(connection.problem).toContain(`center.example failed (${code})`)
    expect(connection.problem).toMatch(problem)
  })

  it.each<[string, () => Promise<unknown>]>([
    ['the request', () => center.next()],
    ['the hello', () => center.greeted()],
  ])('no answer to %s: gives up after 20 seconds', async (_, reach) => {
    const { connection, clock, waiting, goOnline } = start()
    await reach()
    clock.advance(19_999)
    expect(sockets.open()).toHaveLength(1)
    expect(connection.problem).toBeUndefined()
    clock.advance(1)
    expect(sockets.open()).toEqual([])
    expect(connection.problem).toMatch(/no answer.*20 seconds/)
    await waiting(500)
    clock.advance(500)
    await goOnline()
    clock.advance(20_000)
    expect(connection.state).toBe('online')
  })
})

describe('connecting again', () => {
  /** 被拒绝一次，等着再连 */
  async function refused({ waiting, clock }: ReturnType<typeof start>, ms: number) {
    ;(await center.next()).refuse(502)
    await waiting(ms)
    clock.advance(ms - 1)
    expect(sockets.open()).toEqual([])
    clock.advance(1)
    expect(sockets.open()).toHaveLength(1)
  }

  it.each([
    ['half', 0, [500, 1000, 2000, 4000, 8000, 15_000, 15_000]],
    ['three quarters', 0.5, [750, 1500, 3000, 6000, 12_000, 22_500, 22_500]],
    ['all', 1 - Number.EPSILON, [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]],
  ])('waits up to twice as long each time, here %s of it', async (_, random, waits) => {
    vi.mocked(Math.random).mockReturnValue(random)
    const s = start()
    for (const ms of waits) await refused(s, ms)
  })

  it('begins with a second again only after 30 seconds online', async () => {
    const s = start()
    await refused(s, 500)
    await refused(s, 1000)
    let peer = await s.goOnline()
    s.clock.advance(29_999)
    peer.cut()
    await s.waiting(2000)
    s.clock.advance(2000)

    peer = await s.goOnline()
    s.clock.advance(15_000)
    peer.send(ack(1))
    await s.until(ack(1))
    s.clock.advance(15_000)
    peer.cut()
    await s.waiting(500)
  })
})

describe('a silent center', () => {
  it('is left after 30 seconds, and everything that arrives counts', async () => {
    const { connection, clock, events, until, waiting, goOnline } = start()
    const peer = await goOnline()
    clock.advance(20_000)
    peer.send(ack(1))
    await until(ack(1))
    clock.advance(20_000)
    const ponged = new Promise((resolve) => peer.ws.once('pong', resolve))
    peer.ws.ping()
    await ponged
    clock.advance(29_999)
    expect(connection.state).toBe('online')
    clock.advance(1)
    expect(connection.state).toBe('connecting')
    expect(connection.problem).toMatch(/nothing.*30 seconds/)
    expect(connection.send(title('late'))).toBe(false)
    expect(events).toEqual(['state online', 'online', ack(1), 'state connecting', 'offline'])
    await peer.ended()
    await waiting(500)
    clock.advance(500)
    await goOnline()
  })

  it('is not one that takes minutes for a message', async () => {
    const { clock, events, until, goOnline } = start()
    const peer = await goOnline()
    const [socket] = sockets.all
    const whole = frame(JSON.stringify(ack(1)))
    for (const byte of whole.subarray(0, 10)) {
      const arrived = reading(socket!, 1)
      peer.socket.write(Buffer.from([byte]))
      await arrived()
      clock.advance(29_999)
    }
    expect(events).toEqual(['state online', 'online'])
    peer.socket.write(whole.subarray(10))
    await until(ack(1))
    expect(events).toEqual(['state online', 'online', ack(1)])
  })
})

describe('replaced by another program', () => {
  it('stays away for 5 minutes', async () => {
    const { connection, clock, lines, events, until, waiting, goOnline } = start()
    const peer = await goOnline()
    peer.ws.close(CLOSE_REPLACED, WORDS)
    await until('offline')
    expect(connection.state).toBe('replaced')
    expect(connection.problem).toMatch(/another program.*credential of this machine/)
    expect(lines.at(-1)).toMatchObject({
      level: 'warn',
      fields: { state: 'replaced', problem: connection.problem },
    })
    await waiting(5 * MINUTE)
    clock.advance(5 * MINUTE - 1)
    expect(sockets.all).toHaveLength(1)
    clock.advance(1)
    await goOnline()
    expect(events).toEqual([
      'state online',
      'online',
      'state replaced',
      'offline',
      'state online',
      'online',
    ])
  })
})

describe('a center that closes and then hangs', () => {
  it('is believed after 2 seconds: the reason is not lost', async () => {
    const { connection, until } = start()
    const peer = await center.online()
    await until('online')
    // 不读对方的回应，也就不会断开下面的 TCP
    peer.socket.pause()
    peer.socket.write(Buffer.from([0x88, 0x02, 0x0f, 0xa1]))
    await until('offline')
    expect(connection.state).toBe('replaced')
  })
})

describe('messages', () => {
  it('up to 4 MiB are handed over, a longer one ends the connection', async () => {
    const { connection, messages, waiting, until, goOnline } = start()
    const peer = await goOnline()
    peer.ws.send(padded(ack(1), LIMIT))
    await until(ack(1))
    peer.ws.send(padded(ack(2), LIMIT + 1))
    await waiting(500)
    expect(connection.problem).toMatch(/more than 4 MiB/)
    expect(messages()).toEqual([ack(1)])
    expect(await peer.ended()).toBe(1009)
  })

  it.each([
    '{' + WORDS,
    JSON.stringify({ type: WORDS }),
    JSON.stringify({ ...ack(1), ackedSeq: WORDS }),
    Buffer.from(JSON.stringify(ack(2))),
  ])('无法核实的帧后更大确认不得送出 %#', async (bad) => {
    const { connection, messages, waiting, goOnline } = start()
    const peer = await goOnline()
    peer.ws.send(bad)
    peer.send(ack(3))
    await waiting(500)
    expect(messages()).toEqual([])
    expect(connection.state).toBe('connecting')
  })

  it('逐条交出真实来源，重连时更换本地标识', async () => {
    const opened: symbol[] = [],
      received: symbol[] = []
    const { goOnline, waiting, clock, until } = start(
      {},
      { online: (source) => opened.push(source), message: (_, source) => received.push(source) },
    )
    const first = await goOnline()
    first.send(ack(2))
    await until(ack(2))
    first.cut()
    await waiting(500)
    clock.advance(500)
    const second = await goOnline()
    second.send(ack(3))
    await until(ack(3))
    expect(typeof opened[0]).toBe('symbol')
    expect(opened[0]).not.toBe(opened[1])
    expect(received).toEqual(opened)
  })

  it('before the answer to the hello are not handed over', async () => {
    const { events, lines, until } = start()
    const peer = await center.greeted()
    peer.send(ack(1))
    peer.send({ type: 'hello_ok', serverVersion: '1.2.3' })
    peer.send(ack(2))
    await until(ack(2))
    expect(events).toEqual(['state online', 'online', ack(2)])
    expect(lines[0]).toMatchObject({ level: 'warn', fields: { type: 'records_ack' } })
  })

  // 一次读到的几条消息是接连交出来的，中间可能已经断了
  it.each<[string, (s: ReturnType<typeof start>) => void]>([
    ['the connection is lost', (s) => s.clock.advance(30_000)],
    ['it is stopped', (s) => void s.connection.stop()],
  ])('are not handed over any more once %s', async (_, end) => {
    const s = start({}, { message: () => end(s) })
    const peer = await s.goOnline()
    const [socket] = sockets.all
    peer.socket.write(Buffer.concat([1, 2, 3].map((n) => frame(JSON.stringify(ack(n))))))
    await s.until('offline')
    await vi.waitFor(() => expect(socket!.destroyed).toBe(true), soon)
    expect(s.messages()).toEqual([ack(1)])
    expect(s.events).toEqual(['state online', 'online', ack(1), 'state connecting', 'offline'])
  })
})

describe('events', () => {
  it('online and offline come in pairs', async () => {
    const { clock, events, waiting, goOnline } = start()
    const pair = ['state online', 'online', 'state connecting', 'offline']
    for (let round = 0; round < 3; round++) {
      ;(await goOnline()).cut()
      await waiting(500 * 2 ** (2 * round))
      clock.advance(500 * 2 ** (2 * round))
      ;(await center.greeted()).cut()
      await waiting(Math.min(1000 * 2 ** (2 * round), 15_000))
      clock.advance(15_000)
    }
    expect(events).toEqual([...pair, ...pair, ...pair])
  })

  it('whose functions throw are logged, and change nothing', async () => {
    const fail = () => {
      throw new Error(WORDS)
    }
    const s = start({}, { online: fail, message: fail, offline: fail, state: fail })
    const peer = await s.goOnline()
    peer.send(ack(1))
    peer.send(ack(2))
    await s.until(ack(2))
    expect(s.connection.send(title('still here'))).toBe(true)
    await peer.heard('session_info')
    peer.cut()
    await s.waiting(500)
    s.clock.advance(500)
    await s.goOnline()
    expect(s.lines.filter((line) => line.level === 'error').map((line) => line.fields)).toEqual(
      ['state', 'online', 'message', 'message', 'state', 'offline', 'state', 'online'].map(
        (event) => ({ event, code: 'internal' }),
      ),
    )
  })
})

describe('sending', () => {
  it.each(['encoding', 'writing'])('reconnects if %s a message throws', async (when) => {
    const { connection, clock, events, waiting, goOnline } = start()
    const peer = await goOnline()
    const fail = () => {
      throw new Error(WORDS)
    }
    const message = title(WORDS)
    if (when === 'encoding') Object.assign(message, { toJSON: fail })
    else vi.spyOn(WebSocket.prototype, 'send').mockImplementationOnce(fail)
    const accepted = connection.send(message)
    await expect(connection.drained()).resolves.toBeUndefined()
    expect(accepted).toBe(false)
    expect(await peer.ended()).toBe(1006)
    expect(events).toEqual(['state online', 'online', 'state connecting', 'offline'])
    await waiting(500)
    clock.advance(500)
    const next = await goOnline()
    expect(connection.send(title('again'))).toBe(true)
    expect(await next.heard('session_info')).toEqual(title('again'))
  })

  it('ends when the connection begins to close', async () => {
    const { connection, clock, events, until, goOnline } = start()
    const peer = await goOnline()
    // 关闭帧到了，下面的 TCP 还开着：中心不读对方的回应
    peer.socket.pause()
    peer.socket.write(Buffer.from([0x88, 0x02, 0x03, 0xe8]))
    await vi.waitFor(() => expect(connection.send(title('late'))).toBe(false), soon)
    expect(events).toEqual(['state online', 'online'])
    clock.advance(30_000)
    await until('offline')
  })

  it('shows what waits, and tells when it is written', async () => {
    const { connection, goOnline } = start()
    expect(connection.buffered).toBe(0)
    await connection.drained()
    const peer = await goOnline()
    await connection.drained()

    peer.socket.pause()
    // 每帧不超过 4 MiB。先发一帧，再追加一批，避免系统把同一批写操作合并回调。
    const large = title('x'.repeat(3 * 1024 * 1024))
    const batch = 10
    expect(connection.send(title('x'.repeat(LIMIT - 128)))).toBe(true)
    let written = false
    const drained = connection.drained().then(() => (written = true))
    for (let i = 0; i < batch; i++) expect(connection.send(large)).toBe(true)
    expect(connection.buffered).toBeGreaterThan(16 * 1024 * 1024)
    await new Promise((resolve) => setImmediate(resolve))
    expect(written).toBe(false)

    peer.socket.resume()
    await drained
    // 问了之后才交的不算在内
    expect(connection.buffered).toBeGreaterThan(0)
    await connection.drained()
    expect(connection.buffered).toBe(0)
    await vi.waitFor(() => expect(peer.received).toHaveLength(2 + batch), soon)
  })

  it('stops waiting when the connection is lost', async () => {
    const { connection, clock, goOnline } = start()
    const peer = await goOnline()
    peer.socket.pause()
    const large = title('x'.repeat(3 * 1024 * 1024))
    for (let i = 0; i < 6; i++) expect(connection.send(large)).toBe(true)
    const drained = connection.drained()
    clock.advance(30_000)
    await drained
    expect(connection.buffered).toBe(0)
  })
})

describe('stop', () => {
  /** 停下之后什么也不留，也不再连 */
  async function expectStopped({ connection, clock }: ReturnType<typeof start>) {
    await connection.stop()
    expect(sockets.open()).toEqual([])
    expect(clock.pending()).toBe(0)
    const { length } = sockets.all
    clock.advance(60 * MINUTE)
    expect(sockets.all).toHaveLength(length)
    expect(connection.send(title('late'))).toBe(false)
  }

  it('before start: does not connect any more', async () => {
    const s = create()
    await s.connection.stop()
    s.begin()
    expect(sockets.all).toEqual([])
    await expectStopped(s)
    expect(s.events).toEqual([])
  })

  it('while connecting', async () => {
    const s = start()
    await center.next()
    await expectStopped(s)
    expect(s.events).toEqual([])
  })

  it('before anything has been sent', async () => {
    await expectStopped(start())
  })

  it('while the hello is not answered', async () => {
    const s = start()
    const peer = await center.greeted()
    await expectStopped(s)
    expect(await peer.ended()).toBe(1000)
    expect(s.events).toEqual([])
  })

  it('while online: what was sent still arrives', async () => {
    const s = start()
    const peer = await s.goOnline()
    s.connection.send(title('last'))
    await expectStopped(s)
    expect(await peer.ended()).toBe(1000)
    expect(peer.received.at(-1)).toEqual(title('last'))
    expect(s.events).toEqual(['state online', 'online', 'state connecting', 'offline'])
    expect(s.connection.state).toBe('connecting')
  })

  it('while waiting to connect again', async () => {
    const s = start()
    ;(await s.goOnline()).cut()
    await s.waiting(500)
    await expectStopped(s)
    expect(s.events).toEqual(['state online', 'online', 'state connecting', 'offline'])
  })

  it('waits 2 seconds for a center that does not answer', async () => {
    const s = start()
    const peer = await s.goOnline()
    peer.socket.pause()
    let stopped = false
    const stopping = s.connection.stop().then(() => (stopped = true))
    s.clock.advance(1999)
    expect(sockets.open()).toHaveLength(1)
    expect(stopped).toBe(false)
    s.clock.advance(1)
    await stopping
    await expectStopped(s)
  })

  it.each(['state', 'offline'] as const)(
    'again from within %s: settles only when the socket is closed',
    async (event) => {
      const settled: number[] = []
      const again = () => {
        if (s.connection.state === 'online') return
        void s.connection.stop().then(() => settled.push(sockets.open().length))
      }
      const s = start({}, { [event]: again })
      const peer = await s.goOnline()
      peer.socket.pause()
      const stopped = s.connection.stop()
      await new Promise((resolve) => setImmediate(resolve))
      expect(settled).toEqual([])
      s.clock.advance(2000)
      await stopped
      await expectStopped(s)
      expect(settled).toEqual([0])
      expect(s.events).toEqual(['state online', 'online', 'state connecting', 'offline'])
    },
  )

  it('when this side has just given up the line: waits until its socket is closed', async () => {
    const order: string[] = []
    const offline = () => void s.connection.stop().then(() => order.push('stopped'))
    const s = start({}, { offline })
    await s.goOnline()
    sockets.all[0]!.once('close', () => order.push('closed'))
    s.clock.advance(30_000)
    await expectStopped(s)
    expect(order).toEqual(['closed', 'stopped'])
  })

  it.each(['online', 'offline', 'state'] as const)('from within %s', async (event) => {
    const s = start({}, { [event]: () => void s.connection.stop() })
    const peer = await center.online()
    if (event === 'offline') {
      await s.until('online')
      peer.cut()
    }
    await peer.ended()
    await expectStopped(s)
    const online = s.events.filter((e) => e === 'online')
    expect(s.events.filter((e) => e === 'offline')).toHaveLength(online.length)
  })
})

describe('the log', () => {
  it('has one line for each change of the state', async () => {
    const { lines, connection, clock, waiting, goOnline } = start()
    const host = new URL(center.url).host
    const peer = await goOnline()
    peer.cut()
    await waiting(500)
    clock.advance(500)
    await goOnline()
    await connection.stop()
    expect(lines.map(({ level, fields }) => ({ level, ...fields }))).toEqual([
      { level: 'info', state: 'online', host },
      {
        level: 'warn',
        state: 'connecting',
        problem: `the connection to ${host} was lost`,
        times: 1,
      },
      { level: 'info', state: 'online', host },
      { level: 'info' },
    ])
  })

  it('repeats the same reason only every 10 minutes, with the number of times', async () => {
    const { lines, clock, waiting } = start()
    const waits = [500, 1000, 2000, 4000, 8000]
    let passed = 0
    let failures = 0
    while (lines.length < 4) {
      ;(await center.next()).refuse(failures % 2 ? 404 : 502)
      const ms = waits[failures++] ?? 15_000
      await waiting(ms)
      if (passed < 10 * MINUTE) expect(lines).toHaveLength(Math.min(failures, 2))
      clock.advance(ms)
      passed += ms
    }
    expect(passed).toBeLessThan(11 * MINUTE)
    // 每一次都数进去了
    const times = lines.map(({ fields }) => fields.times as number)
    expect(times.slice(0, 2)).toEqual([1, 1])
    expect(times.reduce((sum, n) => sum + n)).toBe(failures)
  })
})

it('a malformed temporary read or cancel cannot interrupt a following receipt', async () => {
  const { goOnline, until, messages, connection } = start()
  const peer = await goOnline()
  for (const type of ['tool_detail_read', 'tool_detail_cancel']) {
    peer.ws.send(JSON.stringify({ type, requestId: WORDS }))
  }
  peer.send(ack(3))
  await until(ack(3))
  expect(messages()).toEqual([ack(3)])
  expect(connection.state).toBe('online')
})
