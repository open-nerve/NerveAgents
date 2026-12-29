import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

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
  return async () => {
    if (server.listening) await new Promise<void>((done) => server.close(() => done()))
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
export function isRunning(home: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(address('run', canonical(home)))
    socket.setTimeout(2000, () => socket.destroy(new Error('timed out')))
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') resolve(false)
      else reject(new Error('cannot check whether nerveagents-edge is running'))
    })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
  })
}
