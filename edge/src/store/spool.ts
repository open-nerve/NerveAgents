// 中心还没确认的记录。每个会话一个文件，逐行 JSON：第一行是格式版本和下一个编号，之后一行一条记录
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DurableRecord } from '@nerveagents/protocol'
import { isDurableRecord } from '@nerveagents/protocol/validate'
import { EdgeError } from '../errors.js'
import {
  appendAt,
  checkId,
  guard,
  keepAside,
  keyedQueue,
  openDir,
  parseJson,
  removeFile,
  writeWhole,
} from './files.js'

const FORMAT_VERSION = 1
const LIMIT_BYTES = 16 * 1024 * 1024
const WHAT = 'spool file'

type WithoutSeq<T> = T extends unknown ? Omit<T, 'seq'> : never
export type NewRecord = WithoutSeq<DurableRecord>

export interface Spool {
  append(sessionId: string, record: NewRecord, lastSeq?: number): Promise<number>
  pending(sessionId: string): DurableRecord[]
  ack(sessionId: string, ackedSeq: number): Promise<void>
  drop(sessionId: string): Promise<void>
  /** 有未确认记录的会话 */
  sessions(): string[]
  /** 打开时发现损坏并丢弃过内容的会话 */
  readonly damaged: string[]
}

interface Entry {
  record: DurableRecord
  line: string
  /** `line` 的字节数。每次追加都要合计一遍，先算好 */
  bytes: number
}

interface Session {
  next: number
  entries: Entry[]
  /** 文件里写成了的字节数。`undefined`：文件的状况不清楚，下次写的时候整个重写 */
  size: number | undefined
}

const toLine = (value: unknown) => `${JSON.stringify(value)}\n`
const toEntry = (record: DurableRecord, line: string): Entry => ({
  record,
  line,
  bytes: Buffer.byteLength(line),
})
const bytesOf = (entries: Entry[]) => entries.reduce((total, entry) => total + entry.bytes, 0)
const contentOf = (next: number, entries: Entry[]) =>
  toLine({ version: FORMAT_VERSION, next }) + entries.map((entry) => entry.line).join('')

/** 读一个会话的文件。损坏的话返回能保留的部分 */
function read(buffer: Buffer): Session & { damaged: boolean } {
  // 最后一个换行符之后是没写完的一行，丢掉不算损坏
  const size = buffer.lastIndexOf('\n') + 1
  const [first = '', ...lines] = buffer.toString('utf8', 0, size).split('\n').slice(0, -1)
  const header = (parseJson(first) ?? {}) as { version?: unknown; next?: unknown }
  const unknownVersion = typeof header.version === 'number' && header.version !== FORMAT_VERSION
  const readable = header.version === FORMAT_VERSION && Number.isSafeInteger(header.next)

  const entries: Entry[] = []
  let next = readable ? (header.next as number) : 1
  let damaged = !readable
  let previous = 0
  // 第一行坏了还能接着读后面的记录；版本不认识就都不能信
  for (const line of unknownVersion ? [] : lines) {
    const record = parseJson(line)
    if (!isDurableRecord(record) || record.seq <= previous) {
      damaged = true
      break
    }
    previous = record.seq
    entries.push(toEntry(record, `${line}\n`))
  }
  next = Math.max(next, previous + 1)
  return { next, entries, size, damaged }
}

export async function openSpool(dir: string, opts: { limitBytes?: number } = {}): Promise<Spool> {
  const limit = opts.limitBytes ?? LIMIT_BYTES
  const sessions = new Map<string, Session>()
  const damaged: string[] = []
  const queue = keyedQueue()
  const pathOf = (sessionId: string) => join(dir, `${sessionId}.jsonl`)

  await guard(WHAT, async () => {
    for (const id of await openDir(dir, 'jsonl')) {
      const found = read(await readFile(pathOf(id)))
      const { next, entries } = found
      let { size } = found
      if (found.damaged) {
        damaged.push(id)
        await keepAside(pathOf(id))
        // 什么都没剩下，连编号也不知道，就当没有这个会话
        if (next === 1) {
          await removeFile(pathOf(id))
          continue
        }
        const content = contentOf(next, entries)
        await writeWhole(pathOf(id), content)
        size = Buffer.byteLength(content)
      }
      sessions.set(id, { next, entries, size })
    }
  })

  /** 整个重写成功后才改内存里的状态 */
  async function rewrite(id: string, session: Session, next: number, entries: Entry[]) {
    const content = contentOf(next, entries)
    // 改名之后同步目录失败时，文件里已经是新内容，内存里还是旧的
    session.size = undefined
    await writeWhole(pathOf(id), content)
    Object.assign(session, { next, entries, size: Buffer.byteLength(content) })
    sessions.set(id, session)
  }

  return {
    damaged,

    async append(sessionId, record, lastSeq = 0) {
      checkId(sessionId)
      return queue(sessionId, async () => {
        const session = sessions.get(sessionId) ?? { next: 1, entries: [], size: undefined }
        const limited = record.kind === 'agent_message' || record.kind === 'approval_requested'
        if (limited && bytesOf(session.entries) >= limit) {
          throw new EdgeError('spool_full', 'the spool of this session is full')
        }
        const seq = Math.max(session.next, lastSeq + 1)
        const line = toLine({ ...record, seq })
        const entry = toEntry(JSON.parse(line) as DurableRecord, line)
        const { size } = session
        await guard(WHAT, async () => {
          if (size === undefined) {
            await rewrite(sessionId, session, session.next, [...session.entries, entry])
          } else {
            await appendAt(pathOf(sessionId), line, size)
            session.entries.push(entry)
            session.size = size + entry.bytes
          }
          session.next = seq + 1
        })
        return seq
      })
    },

    pending(sessionId) {
      checkId(sessionId)
      return sessions.get(sessionId)?.entries.map((entry) => entry.record) ?? []
    },

    async ack(sessionId, ackedSeq) {
      checkId(sessionId)
      return queue(sessionId, async () => {
        const session = sessions.get(sessionId)
        if (!session) return
        const entries = session.entries.filter((entry) => entry.record.seq > ackedSeq)
        const next = ackedSeq >= session.next ? ackedSeq + 1 : session.next
        if (entries.length === session.entries.length && next === session.next) return
        await guard(WHAT, () => rewrite(sessionId, session, next, entries))
      })
    },

    async drop(sessionId) {
      checkId(sessionId)
      return queue(sessionId, async () => {
        const session = sessions.get(sessionId)
        if (session) session.size = undefined
        await guard(WHAT, () => removeFile(pathOf(sessionId)))
        sessions.delete(sessionId)
      })
    },

    sessions: () => [...sessions].filter(([, s]) => s.entries.length > 0).map(([id]) => id),
  }
}
