import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createServer } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { test } from '@playwright/test'
import { databases, run, guard } from './setup.js'
import { startProxy, type Proxy } from '../helpers/flaky-proxy.js'

const root = fileURLToPath(new URL('../dist/browser/', import.meta.url))
const host = '127.0.0.1'

interface Center {
  url: string
  proxyUrl: string
  password: string
  cert: string
  link: Proxy
  hasInDump(markers: string[]): boolean[]
  memory(): number
  close(): Promise<void>
}

export async function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

/** 不改任何 HTTP 头或 WebSocket 帧。先监听，拿到公开地址才能启动中心。 */
export async function entrance(dir: string, target: () => number, undo: (() => Promise<void>)[]) {
  const sockets = new Set<Socket>()
  const server = createServer(
    {
      key: readFileSync(join(dir, 'key')),
      cert: readFileSync(join(dir, 'cert')),
    },
    (socket) => {
      const port = target()
      if (!port) return socket.destroy()
      const peer = connect(port, host)
      socket.on('error', () => peer.destroy()).on('close', () => peer.destroy())
      peer.on('error', () => socket.destroy()).on('close', () => socket.destroy())
      socket.pipe(peer).pipe(socket)
    },
  )
  // 浏览器会预连，甚至还没开始 TLS 握手。关门时一起结束。
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0, host)
  await once(server, 'listening')
  undo.push(async () => {
    server.close()
    for (const socket of sockets) socket.destroy()
    await once(server, 'close')
  })
  return `https://${host}:${(server.address() as AddressInfo).port}`
}

export async function startCenter(path: string, fault: (error: Error) => void): Promise<Center> {
  const binary = join(root, 'nerveagents-server')
  if (![binary, join(root, 'web/index.html'), join(root, 'edge/package.tgz')].every(existsSync)) {
    throw new Error('missing browser test build, run make test-e2e')
  }
  const dir = mkdtempSync(join(tmpdir(), 'nerveagents-browser-'))
  const undo: (() => Promise<void>)[] = []
  let child: ChildProcess | undefined
  let closing: Promise<void> | undefined

  const clear = guard(() => {
    child?.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  })

  async function cleanup() {
    const errors: unknown[] = []
    for (const stop of undo.reverse()) {
      try {
        await within(stop(), 32_000, 'browser test cleanup timed out')
      } catch (error) {
        errors.push(error)
      }
    }
    clear()
    if (errors.length) throw new AggregateError(errors, 'browser test cleanup failed')
  }
  const close = () => (closing ??= cleanup())

  try {
    const cert = join(dir, 'cert')
    run('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      `subjectAltName=IP:${host}`,
      '-keyout',
      join(dir, 'key'),
      '-out',
      cert,
    ])
    const password = randomUUID()
    const db = databases(test.info().parallelIndex)
    undo.push(db.close)
    let backend = 0
    const url = (await entrance(dir, () => backend, undo)) + path
    const server = spawn(binary, {
      cwd: dir,
      env: {
        TMPDIR: dir,
        HOME: dir,
        NA_PUBLIC_URL: url,
        NA_LISTEN_ADDR: `${host}:0`,
        ...db.env,
        NA_INITIAL_PASSWORD: password,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    child = server
    const ended = new Promise<number | null>((resolve) => server.once('close', resolve))
    undo.push(async () => {
      server.kill('SIGTERM')
      if ((await ended) !== 0 && backend)
        throw new Error('the browser test center did not stop cleanly')
    })
    const ready = new Promise<number>((resolve, reject) => {
      const failed = () => {
        if (closing) return
        const error = new Error('the browser test center stopped unexpectedly')
        if (backend) fault(error)
        else reject(error)
      }
      server.on('error', failed)
      void ended.then(failed)
      createInterface({ input: server.stderr }).on('line', (line) => {
        if (backend) return
        try {
          const { msg, address } = JSON.parse(line)
          if (msg === 'server listening') resolve(Number(address.split(':')[1]))
        } catch {
          reject(new Error('invalid startup log from the browser test center'))
        }
      })
    })
    backend = await within(ready, 30_000, 'the browser test center did not start')
    const link = await startProxy(`http://${host}:${backend}`, fault)
    undo.push(() => link.close())
    const proxyUrl = (await entrance(dir, () => Number(new URL(link.url).port), undo)) + path
    return {
      url,
      proxyUrl,
      password,
      cert,
      link,
      close,
      hasInDump: db.hasInDump,
      memory: () => {
        const hwm = /VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${server.pid}/status`, 'utf8'))
        if (!hwm) throw new Error('Missing peak memory')
        return Number(hwm[1])
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
