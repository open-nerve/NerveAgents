// 与执行连接分离的标准输入输出。没有向调用者开放任意 RPC 的入口。
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import type { AgentProfile } from '../types.js'
import { combineDirectory } from './tool-locator.js'
import { parseVersion } from '../version.js'
import { isRecord, toolIdentifier } from './wire.js'

type Profile = Pick<AgentProfile, 'cliPath' | 'env' | 'verifiedCliVersion'>
type Method = 'initialize' | 'thread/read' | 'thread/turns/list' | 'thread/items/read'
type Failure = 'unavailable' | 'timeout' | 'cancelled' | 'unsupported'
type Reply = Record<string, unknown>
type Pending = { id: number; resolve(value: Reply): void; reject(error: ReadError): void }
const FRAME_LIMIT = 8 * 1024 * 1024
const PAGE_LIMIT = 4

export class ReadError extends Error {
  constructor(readonly reason: Failure = 'unavailable') {
    super(reason)
  }
}
const interrupted = (signal: AbortSignal): ReadError =>
  new ReadError(
    signal.reason instanceof Error && signal.reason.name === 'TimeoutError'
      ? 'timeout'
      : 'cancelled',
  )

class Process {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>
  private readonly exited: Promise<void>
  private pending: Pending | undefined
  private id = 0
  private failure: ReadError | undefined
  private bytes = 0
  private parts: Buffer[] = []
  private readonly abort = () => this.stop(interrupted(this.signal))
  constructor(
    profile: Profile,
    private readonly signal: AbortSignal,
  ) {
    if (signal.aborted) throw interrupted(signal)
    const child = (this.child = spawn(profile.cliPath, ['app-server', '--stdio'], {
      cwd: '/',
      env: { ...process.env, ...profile.env },
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: true,
    }))
    const fail = () => this.stop()
    this.exited = new Promise((resolve) => {
      child.once('close', () => resolve())
    })
    child.once('error', fail)
    child.once('exit', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.on('end', fail)
    child.stdout.on('data', (chunk: Buffer) => this.data(chunk))
    signal.addEventListener('abort', this.abort, { once: true })
  }
  // 读进程没有执行中的命令或待保存的回合。不让失去响应的子进程拖过截止时间。
  private stop(error = new ReadError()) {
    if (this.failure) return
    this.failure = error
    this.signal.removeEventListener('abort', this.abort)
    const { pid } = this.child
    if (pid !== undefined) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        /* 已经退出 */
      }
    }
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    this.parts = []
    this.pending?.reject(error)
    this.pending = undefined
  }
  async close() {
    if (this.failure || this.pending) {
      this.stop()
      return this.exited
    }
    // 正常完成时给进程一次读完通知、自行关闭存储的机会。异常、取消和超时不等待。
    const timer = setTimeout(() => this.stop(), 250)
    try {
      this.child.stdin.end()
      await this.exited
    } finally {
      clearTimeout(timer)
    }
  }
  private data(chunk: Buffer) {
    let start = 0
    while (start < chunk.length && !this.failure) {
      const newline = chunk.indexOf(10, start)
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline)
      this.bytes += part.length
      if (this.bytes > FRAME_LIMIT) return this.stop()
      this.parts.push(part)
      if (newline < 0) return
      try {
        const frame = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          Buffer.concat(this.parts, this.bytes),
        )
        this.frame(JSON.parse(frame))
      } catch {
        return this.stop()
      }
      this.parts = []
      this.bytes = 0
      start = newline + 1
    }
  }
  private frame(msg: unknown) {
    if (!isRecord(msg)) return this.stop()
    if (!('id' in msg) && typeof msg.method === 'string') return
    const pending = this.pending
    if (
      !pending ||
      pending.id !== msg.id ||
      'method' in msg ||
      'error' in msg ||
      !isRecord(msg.result)
    )
      return this.stop()
    this.pending = undefined
    pending.resolve(msg.result)
  }
  async init() {
    const info = await this.request('initialize', {
      clientInfo: { name: 'nerveagents', version: '1' },
      capabilities: { experimentalApi: true },
    })
    if (typeof info.userAgent !== 'string') throw new ReadError()
    this.child.stdin.write('{"method":"initialized"}\n')
    return info.userAgent
  }
  request(method: Method, params: Reply): Promise<Reply> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.pending) return Promise.reject(new ReadError())
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject }
      this.child.stdin.write(JSON.stringify({ method, params, id }) + '\n')
    })
  }
}

export class InvalidDirectory extends ReadError {}
function owned(part: Reply, id: string) {
  return !('branchId' in part) && (!('threadId' in part) || part.threadId === id)
}
export class HistoryReader {
  constructor(private readonly profile: Profile) {}
  async probe(signal: AbortSignal) {
    const rpc = new Process(this.profile, signal)
    try {
      return await rpc.init()
    } finally {
      await rpc.close()
    }
  }
  async open(threadId: string, cwd: string, signal: AbortSignal) {
    if (!toolIdentifier(threadId) || !cwd.startsWith('/')) throw new ReadError()
    const rpc = new Process(this.profile, signal)
    try {
      if (parseVersion(await rpc.init()) !== this.profile.verifiedCliVersion)
        throw new InvalidDirectory()
      const reply = await rpc.request('thread/read', { threadId, includeTurns: false })
      const { thread } = reply
      if (
        !owned(reply, threadId) ||
        !isRecord(thread) ||
        !owned(thread, threadId) ||
        thread.id !== threadId ||
        thread.cwd !== cwd ||
        !Array.isArray(thread.turns) ||
        thread.turns.length
      )
        throw new InvalidDirectory()
      if (thread.historyMode === 'legacy') throw new ReadError('unsupported')
      if (thread.historyMode !== 'paginated') throw new ReadError()
      return new NativeThread(rpc, threadId)
    } catch (error) {
      await rpc.close()
      throw error
    }
  }
}

class NativeThread {
  constructor(
    private readonly rpc: Process,
    private readonly threadId: string,
  ) {}
  close() {
    return this.rpc.close()
  }
  async latest() {
    const page = await this.page(1)
    return page.ids[0]
  }
  private async page(limit: number, cursor?: string) {
    const response = await this.rpc.request('thread/turns/list', {
      threadId: this.threadId,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
      limit,
      ...(cursor && { cursor }),
    })
    const { data, itemsRevision, nextCursor } = response
    if (!owned(response, this.threadId)) throw new InvalidDirectory()
    if (!Array.isArray(data) || data.length > limit) throw new InvalidDirectory()
    const ids = (data as unknown[]).map((row) => {
      if (
        !isRecord(row) ||
        !owned(row, this.threadId) ||
        !toolIdentifier(row.id) ||
        row.itemsView !== 'notLoaded' ||
        !Array.isArray(row.items) ||
        row.items.length
      )
        throw new InvalidDirectory()
      return row.id
    })
    if (
      nextCursor != null &&
      (typeof nextCursor !== 'string' || !nextCursor || !ids.length || nextCursor.length > 16384)
    )
      throw new InvalidDirectory()
    if (itemsRevision != null && (typeof itemsRevision !== 'string' || !itemsRevision))
      throw new InvalidDirectory()
    return { ids, nextCursor, revision: itemsRevision ?? undefined }
  }
  async directory(lower?: string) {
    // 旧游标可能仍然可用。版本一变，整次从第一页重来，重试也占用四页预算。
    const pages: { turns: string[]; revision?: string }[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    let revision: string | undefined
    for (let i = 0; i < PAGE_LIMIT; i++) {
      const page = await this.page(50, cursor)
      if (cursor && (!revision || revision !== page.revision)) {
        cursor = undefined
        pages.length = 0
        cursors.clear()
        continue
      }
      revision = page.revision
      pages.push({ turns: page.ids, ...(revision && { revision }) })
      const end = lower ? page.ids.indexOf(lower) : -1
      if (lower ? end >= 0 : !page.nextCursor) {
        const dir = combineDirectory(pages, true)
        if (!dir) throw new InvalidDirectory()
        if (end >= 0) dir.turns.length -= page.ids.length - end - 1
        return dir
      }
      if (!revision || !page.nextCursor || cursors.has(page.nextCursor))
        throw new InvalidDirectory()
      cursor = page.nextCursor
      cursors.add(cursor)
    }
    throw new InvalidDirectory()
  }
  item(turnId: string, itemId: string) {
    if (!toolIdentifier(turnId) || !toolIdentifier(itemId)) throw new ReadError()
    return this.rpc.request('thread/items/read', {
      threadId: this.threadId,
      turnId,
      itemIds: [itemId],
      deferImages: true,
    })
  }
}
