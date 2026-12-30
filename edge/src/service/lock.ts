import { createHash } from 'node:crypto'
import { fstatSync, realpathSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

type Purpose = 'run' | 'manage'

export class AlreadyRunningError extends Error {
  constructor(purpose: Purpose) {
    super(
      purpose === 'run'
        ? 'nerveagents-edge is already running'
        : 'another management command is already running',
    )
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    // 首次安装进程先拿锁再创建目录。不能因为目录出现就换了锁。
    return resolve(path)
  }
}

// 抽象套接字不落盘，进程被杀时由内核收回。全机可见，只用来占名字，不传递状态。
function address(purpose: Purpose, path?: string) {
  const suffix = path === undefined ? '' : '-' + createHash('sha256').update(path).digest('hex')
  return '\0nerveagents-' + process.getuid!() + '-' + purpose + suffix
}

// 只能用本进程实际持有的锁切换，不能把 isRunning 返回的其他进程当成自己。
const held = new Map<string, Server>()
export function holdsLock(home: string, purpose: Purpose): boolean {
  return held.has(address(purpose, canonical(home)))
}

// mv 可能比父进程活得久。把两把锁一同传给它，否则父进程被杀后另一次启动可能重做交换。
// Node 未提供读取监听套接字 fd 的公共接口。能力探测时也检查，不支持则保留原根。
export function exchangeLocks(home: string, probe = false): number[] {
  const locks: Purpose[] = probe ? ['run'] : ['run', 'manage']
  return locks.map((purpose) => {
    const server = held.get(address(purpose, canonical(home))) as
      (Server & { _handle?: { fd?: number } }) | undefined
    const fd = server?._handle?.fd
    if (fd === undefined || fd < 0 || !fstatSync(fd).isSocket())
      throw new Error('cannot pass the installation lock')
    return fd
  })
}

export async function waitForMaintenance(home: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted()
    try {
      return await acquireLock(home, 'manage')
    } catch (error) {
      if (!(error instanceof AlreadyRunningError)) throw error
      await wait(50, undefined, { signal })
    }
  }
}

async function bind(purpose: Purpose, path?: string) {
  const server = createServer((s) => s.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'EADDRINUSE'
          ? new AlreadyRunningError(purpose)
          : new Error('cannot lock this installation'),
      ),
    )
    server.listen(address(purpose, path), resolve)
  })
  held.set(address(purpose, path), server)
  return async () => {
    if (!server.listening) return
    held.delete(address(purpose, path))
    await new Promise<void>((done) => server.close(() => done()))
  }
}

// 安装目录的锁只看实际位置。两个进程即使 HOME 不同，也不能同时动同一份状态。
// 默认安装再锁住用户编号，避免改了 HOME 后以为另一份默认安装也可以启动。
export async function acquireLock(
  home: string,
  purpose: Purpose = 'run',
): Promise<() => Promise<void>> {
  const path = canonical(home)
  const release = await bind(purpose, path)
  if (path !== canonical(join(homedir(), '.nerveagents'))) return release
  try {
    const releaseUser = await bind(purpose)
    return async () => {
      await releaseUser()
      await release()
    }
  } catch (error) {
    await release()
    throw error
  }
}

// 探测不能自己拿锁，否则刚好要启动的服务会因为 status 而退出。
export function isRunning(home: string, purpose: Purpose = 'run'): Promise<boolean> {
  return probe(home, purpose, true)
}

function probe(home: string, purpose: Purpose, retry: boolean): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(address(purpose, canonical(home)))
    socket.setTimeout(2000, () => socket.destroy(new Error('timed out')))
    socket.once('error', (error: NodeJS.ErrnoException) => {
      // 连接已经发出、尚未被接收时对端可能刚好释放锁。再确认一次，不能直接当成空闲。
      if (retry && error.code === 'ECONNRESET') resolve(probe(home, purpose, false))
      else if (error.code === 'ECONNREFUSED') resolve(false)
      else reject(new Error('cannot check whether nerveagents-edge is running'))
    })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
  })
}
