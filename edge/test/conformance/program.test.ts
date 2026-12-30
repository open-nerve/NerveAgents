import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createConnection, Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROTOCOL_VERSION } from '@nerveagents/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { checks } from '../../conformance/checks.js'
import * as harness from '../../conformance/harness.js'
import { startProgram } from '../../conformance/program.js'
import { remaining, stopRemaining } from './cleanup.js'

vi.mock('node:child_process', { spy: true })

let root: string
let bench: Awaited<ReturnType<typeof harness.createBench>>
let centers: WebSocketServer[]
let servers: Server[]
const clients: WebSocket[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nerveagents-program-'))
  const cli = join(root, 'program.mjs')
  vi.stubEnv('PATH', root)
  vi.stubEnv('HOME', root)
  vi.stubEnv('CODEX_HOME', root)
  vi.stubEnv('FAKE_AGENT_STATE', join(root, 'state'))
  vi.stubEnv('IGNORE_TERM', '')
  // 子进程只负责响应退出信号。用例自己建连接，检查重连、断开和关停的顺序。
  await writeFile(
    cli,
    `
    import { writeFileSync } from 'node:fs'
    const parent = process.ppid
    setInterval(() => { if (process.ppid !== parent) process.exit() }, 200)
    process.on('SIGTERM', () => { if (!process.env.IGNORE_TERM) process.exit(0) })
    writeFileSync('ready', '')
  `,
  )
  bench = await harness.createBench({
    root,
    agent: 'codex',
    program: { cli, codex: { cliPath: cli, adapterCommand: [cli] } },
    signal: new AbortController().signal,
    note: vi.fn(),
    driver: {
      blockedCommands: [],
      open: vi.fn(),
      detect: vi.fn(),
      listOptions: vi.fn(),
      close: vi.fn(),
    },
  })
  servers = vi.spyOn(Server.prototype, 'listen').mock.contexts as Server[]
  centers = vi.spyOn(WebSocketServer.prototype, 'address').mock.contexts as WebSocketServer[]
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const client of clients.splice(0)) client.terminate()
  for (const center of new Set(centers)) {
    for (const peer of center.clients) peer.terminate()
    if (center.address()) center.close()
  }
  for (const server of servers) if (server.listening) server.close()
  // 超时用例的 stop 会按设计拒绝，再次调用 close 会得到同一个错误。
  await bench.close().catch(() => {})
  vi.unstubAllEnvs()
  await vi.waitFor(() => expect(stopRemaining(root)).toBe(0))
  await rm(root, { recursive: true, force: true })
})

function clean() {
  expect(remaining(root).length).toBe(0)
  for (const server of servers) expect(server.listening).toBe(false)
  for (const center of new Set(centers)) {
    expect(center.address()).toBeNull()
    expect(center.clients.size).toBe(0)
  }
}

async function ready() {
  await vi.waitFor(() => expect(existsSync(join(root, 'home/ready'))).toBe(true), { timeout: 5000 })
}

async function openPeer() {
  const { serverUrl, machineId } = JSON.parse(
    await readFile(join(root, 'home/config.json'), 'utf8'),
  )
  const credential = await readFile(join(root, 'home/credential'), 'utf8')
  const client = new WebSocket(serverUrl)
  clients.push(client)
  await once(client, 'open')
  const hello = {
    type: 'hello',
    protocolVersion: PROTOCOL_VERSION,
    machineId,
    credential,
    edgeVersion: '0.1.0',
  }
  return { client, hello }
}

async function connect() {
  const { client, hello } = await openPeer()
  client.send(JSON.stringify(hello))
  await once(client, 'message')
  return client
}

it('does not leave a listener when creating the program directory fails', async () => {
  await mkdir(join(root, 'home'))
  await expect(startProgram(bench)).rejects.toMatchObject({ code: 'EEXIST' })
  clean()
})

it('closes the listener if preparing the configuration fails', async () => {
  Object.defineProperty(bench.program, 'codex', {
    get() {
      throw new Error('bad configuration')
    },
  })
  await expect(startProgram(bench)).rejects.toThrow('bad configuration')
  clean()
})

it('handles a failed spawn and closes the listener', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  vi.mocked(spawn).mockImplementationOnce(() => {
    const failed = actual.spawn(join(root, 'missing'))
    failed.on('error', () => {})
    return failed
  })
  await expect(startProgram(bench)).rejects.toMatchObject({ code: 'ENOENT' })
  clean()
})

it('stops the program even when the chat was never registered', async () => {
  vi.spyOn(bench, 'chat').mockImplementationOnce(async () => {
    await ready()
    await connect()
    throw new Error('chat failed')
  })
  const check = checks.find(({ name }) => name === 'killed-edge')!
  await expect(check.run(bench)).rejects.toThrow('chat failed')
  clean()
})

it('waits for a new connection and closes even a peer that stays open', async () => {
  const program = await startProgram(bench)
  const chat = await bench.chat({ manager: program.manager })
  await ready()
  const client = await connect()
  client.terminate()
  await vi.waitFor(() => expect(centers[0]!.clients.size).toBe(0))
  // 断开后，在新的握手前，不能把指令发到旧连接上。
  vi.spyOn(bench, 'until').mockImplementationOnce(async (_, _ms, read) => {
    expect(read()).toBeUndefined()
    throw new Error('waiting')
  })
  await expect(chat.cancel('turn')).rejects.toThrow('waiting')
  const peer = await connect()
  const url = new URL(peer.url)
  const halfOpen = createConnection(Number(url.port), url.hostname)
  // 对端强制关闭连接时，操作系统也可能报告连接重置。
  halfOpen.on('error', () => {})
  try {
    await once(halfOpen, 'connect')
    halfOpen.write('GET / HTTP/1.1\r\nConnection: Upgrade\r\n')
    await harness.within(
      'all connections close without help from the peer',
      2000,
      Promise.all([chat.stop(), program.stop(), bench.close()]),
    )
    clean()
    await vi.waitFor(() => expect(halfOpen.destroyed).toBe(true))
  } finally {
    halfOpen.destroy()
  }
})

it.each(['machine', 'credential', 'protocol', 'no hello'])(
  'only the checked program can receive commands (%s)',
  async (fault) => {
    const program = await startProgram(bench)
    await ready()
    const peer = await connect()
    const { client, hello } = await openPeer()
    const received: string[] = []
    client.on('message', (data) => received.push(JSON.parse(String(data)).type))
    if (fault === 'machine') hello.machineId += '-other'
    if (fault === 'credential') hello.credential += '-other'
    if (fault === 'protocol') hello.protocolVersion++
    const first =
      fault === 'no hello' ? { type: 'command_result', commandId: 'c1', ok: true } : hello
    client.send(JSON.stringify(first))
    await vi.waitFor(() =>
      expect(client.readyState === WebSocket.CLOSED || received.length > 0).toBe(true),
    )
    expect(received).toEqual([])
    const watched: string[] = []
    peer.on('message', (data) => watched.push(JSON.parse(String(data)).type))
    const chat = await bench.chat({ manager: program.manager })
    await vi.waitFor(() => expect(watched).toContain('watch'))
    await chat.stop()
    clean()
  },
)

it('fails a follow-up prompt that silently starts another native session', async () => {
  const program = await startProgram(bench)
  const chat = await bench.chat({ manager: program.manager })
  await ready()
  const peer = await connect()
  peer.on('message', (data) => {
    const { type, commandId } = JSON.parse(String(data))
    if (type !== 'command') return
    const result = { nativeSessionId: 'session-' + commandId }
    peer.send(JSON.stringify({ type: 'command_result', commandId, ok: true, result }))
  })
  await chat.send('first')
  await expect(chat.send('second')).rejects.toThrow('a follow-up uses the same native session')
  await chat.stop()
  clean()
})

it('forces a stuck program to exit and reports the timeout', async () => {
  vi.stubEnv('IGNORE_TERM', '1')
  const program = await startProgram(bench)
  const chat = await bench.chat({ manager: program.manager })
  await ready()
  vi.spyOn(harness, 'within').mockRejectedValueOnce(new Error('timed out'))
  await expect(chat.stop()).rejects.toThrow('timed out')
  clean()
})
