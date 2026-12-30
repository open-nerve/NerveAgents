import { constants } from 'node:fs'
import { mkdir, lstat, open, unlink } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { EdgeStatus } from '../edge.js'
import { isRunning } from './lock.js'

export interface LocalStatus extends EdgeStatus {
  version: string
  awaitingActivation?: true
  lastError?: string
  storageIssue?: 'storage_error' | 'spool_full'
  logError?: boolean
}

const timeout = 2000
// 一次连接只有一个字节的请求，不依赖数据的分段方式。
const QUERY = '?'
const STOP_IDLE = '!'
const unavailable = () => new Error('cannot read the status of nerveagents-edge')

// 路径长度可能超过 Linux 的套接字名上限。固定住私有目录，从文件描述符找过去。
async function location(home: string, create: boolean) {
  const dir = join(home, 'run')
  if (create) {
    try {
      await mkdir(dir, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  const handle = await open(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const { mode, uid } = await handle.stat()
    if (uid !== process.getuid!() || mode & 0o077) throw unavailable()
    return { handle, path: `/proc/self/fd/${handle.fd}/status.sock` }
  } catch (error) {
    await handle.close()
    throw error
  }
}

/** 拿到单实例锁以后才允许清除崩溃留下的套接字。 */
export async function serveStatus(
  home: string,
  snapshot: () => LocalStatus | undefined,
  stop: () => void,
  startup?: {
    canStopStarting(): boolean
    replied?(sent: boolean): void
  },
): Promise<() => Promise<void>> {
  const { path, handle } = await location(home, true).catch(() => {
    throw unavailable()
  })
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(timeout, () => socket.destroy())
    socket.once('data', (request: Buffer) => {
      const command = request.toString()
      if (command !== QUERY && command !== STOP_IDLE) return socket.destroy()
      // 查询和停止之间不能让出事件循环。新的指令要么已占了回合，要么会被拒绝。
      const state = snapshot()
      const preparing = startup?.canStopStarting()
      if (command === QUERY) {
        if (!state) return socket.end('starting')
        if (preparing && startup?.replied) {
          // 写出状态只能说明本机响应已完成，是否采纳仍要由安装器的程序选择证明。
          socket.once('finish', () => startup.replied?.(true))
          socket.once('close', (failed) => {
            if (failed || !socket.writableFinished) startup.replied?.(false)
          })
        }
        socket.end(JSON.stringify(state))
      } else if (!preparing && !state) socket.end('starting')
      else if (!preparing && (state?.runningTurns || state?.recovering || state?.waitingRecords))
        socket.end('busy')
      else {
        stop()
        socket.end('stopping')
      }
    })
  })
  server.maxConnections = 16
  try {
    const old = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (old) {
      if (!old.isSocket() || old.uid !== process.getuid!() || old.nlink !== 1) throw unavailable()
      await unlink(path)
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, resolve)
    })
  } catch {
    await handle.close()
    throw unavailable()
  }
  return async () => {
    await new Promise<void>((done) => server.close(() => done()))
    await handle.close()
  }
}

async function request(home: string, command: typeof QUERY | typeof STOP_IDLE): Promise<string> {
  const { path, handle } = await location(home, false).catch(() => {
    throw unavailable()
  })
  try {
    const node = await lstat(path).catch(() => {
      throw unavailable()
    })
    if (!node.isSocket() || node.nlink !== 1 || node.uid !== process.getuid!()) throw unavailable()
    return await new Promise<string>((resolve, reject) => {
      const socket = createConnection(path)
      const timer = setTimeout(() => socket.destroy(unavailable()), timeout)
      let text = ''
      socket.on('error', () => reject(unavailable()))
      socket.on('close', () => clearTimeout(timer))
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        text += chunk
        if (text.length > 65536) socket.destroy(unavailable())
      })
      socket.on('end', () => resolve(text))
      socket.end(command)
    })
  } finally {
    await handle.close()
  }
}

export async function readStatus(home: string): Promise<LocalStatus | undefined> {
  if (!(await isRunning(home))) return undefined
  const text = await request(home, QUERY)
  try {
    const state = JSON.parse(text) as LocalStatus
    if (
      typeof state.version === 'string' &&
      typeof state.recovering === 'boolean' &&
      Number.isSafeInteger(state.runningTurns) &&
      state.runningTurns >= 0 &&
      Number.isSafeInteger(state.waitingRecords) &&
      state.waitingRecords >= 0 &&
      state.damaged &&
      typeof state.link === 'string'
    )
      return state
  } catch {
    // 响应可能只有半截。升级命令绝不能把未知状态当作空闲。
  }
  throw unavailable()
}

export async function requestIdleStop(home: string): Promise<'absent' | 'busy' | 'stopped'> {
  if (!(await isRunning(home))) return 'absent'
  const reply = await request(home, STOP_IDLE)
  if (reply === 'busy') return 'busy'
  if (reply !== 'stopping') throw unavailable()
  const end = performance.now() + 40_000
  while (await isRunning(home)) {
    if (performance.now() >= end) throw new Error('nerveagents-edge has not stopped')
    await wait(50)
  }
  return 'stopped'
}
