// 中心还没确认的记录。每个会话一个文件，逐行 JSON：第一行是格式版本、下一个编号和最近已确认的结尾对应的回合编号，之后一行一条记录
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DurableRecord } from '@nerveagents/protocol'
import { isDurableRecord } from '@nerveagents/protocol/validate'
import { EdgeError } from '../errors.js'
import {
  appendAt,
  checkId,
  guard,
  invalidData,
  isDiskFull,
  isId,
  keepAside,
  keyedQueue,
  openDir,
  parseJson,
  removeFile,
  toJson,
  writeWhole,
} from './files.js'

const FORMAT_VERSION = 1
const LIMIT_BYTES = 16 * 1024 * 1024
/** 一条记录的上限。只在写的时候查：以前写下的更长的照样读 */
const MAX_RECORD_BYTES = 2 * 1024 * 1024
const WHAT = 'spool file'

type WithoutSeq<T> = T extends unknown ? Omit<T, 'seq'> : never
export type NewRecord = WithoutSeq<DurableRecord>

export interface Spool {
  append(sessionId: string, record: NewRecord, lastSeq?: number): Promise<number>
  /** 只要编号比 `after` 大的，最多 `limit` 条。每次都重新解析，全要的话积压很多时不便宜 */
  pending(sessionId: string, after?: number, limit?: number): DurableRecord[]
  /** 所有会话的待确认记录总数，不读正文 */
  pendingCount(): number
  /** 包括中心已经确认的。恢复时用来辨别已结束但标记还没清掉的回合 */
  lastEndedTurn(sessionId: string): string | undefined
  ack(sessionId: string, ackedSeq: number): Promise<void>
  drop(sessionId: string): Promise<void>
  /** 有未确认记录的会话 */
  sessions(): string[]
  /** 打开时发现损坏并丢弃过内容的会话 */
  readonly damaged: string[]
}

interface Entry {
  seq: number
  line: string
  end?: string
}

interface Session {
  next: number
  confirmedEnd: string | undefined
  entries: Entry[]
  /** 有效记录的字节数，包含每行末尾的换行，不含版本行和损坏的内容 */
  pendingBytes: number
  /** 文件里写成了的字节数。`undefined`：文件的状况不清楚，下次写的时候整个重写 */
  size: number | undefined
}

const toLine = (value: unknown) => `${JSON.stringify(value)}\n`

/** 编号严格递增但可能跳号。每次补一批，只定位到第一个还没发过的编号。 */
function firstAfter(entries: Entry[], seq: number) {
  let low = 0
  let high = entries.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (entries[mid]!.seq <= seq) low = mid + 1
    else high = mid
  }
  return low
}

const toNumber = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0

function entryOf(seq: number, line: string, record: NewRecord): Entry {
  return record.kind === 'turn_end' ? { seq, line, end: record.turnId } : { seq, line }
}

/** 只在已经写成的有效记录里找，不能把尚未确认的结尾提前写到文件头里 */
function latestEnd(session: Session, count = session.entries.length) {
  for (let i = count - 1; i >= 0; i--) {
    const { end } = session.entries[i]!
    if (end !== undefined) return end
  }
  return session.confirmedEnd
}

/** 读一个会话的文件。损坏的话只跳过坏的行 */
function read(buffer: Buffer): Session & { damaged: boolean } {
  // 最后一个换行符之后是没写完的一行，丢掉不算损坏
  const size = buffer.lastIndexOf('\n') + 1
  const [first = '', ...lines] = buffer.toString('utf8', 0, size).split('\n').slice(0, -1)
  const header = (parseJson(first) ?? {}) as {
    version?: unknown
    next?: unknown
    lastEnd?: unknown
  }
  const unknownVersion = typeof header.version === 'number' && header.version !== FORMAT_VERSION
  const headerNext = toNumber(header.next)
  const confirmedEnd =
    header.version === FORMAT_VERSION && headerNext > 0 && isId(header.lastEnd)
      ? header.lastEnd
      : undefined
  const entries: Entry[] = []
  let pendingBytes = 0
  let damaged = header.version !== FORMAT_VERSION || headerNext === 0
  // 读得出编号的最大那个，包括坏行和第一行位置上的记录
  let highest = toNumber((header as { seq?: unknown }).seq)
  let previous = 0
  for (const line of lines) {
    const record = parseJson(line)
    highest = Math.max(highest, toNumber((record as { seq?: unknown } | null | undefined)?.seq))
    // 版本不认识时一条都不用，但上面的编号还是要看
    if (unknownVersion || !isDurableRecord(record) || record.seq <= previous) {
      damaged = true
      continue
    }
    previous = record.seq
    entries.push(entryOf(record.seq, `${line}\n`, record))
    pendingBytes += Buffer.byteLength(line) + 1
  }
  // 损坏之后编号绝不能重用：坏掉的行用过哪些号已经读不出来，按行数往上算，宁可跳号
  const base = headerNext || 1
  const next = Math.max(damaged ? base + lines.length : base, highest + 1)
  return { next, confirmedEnd, entries, pendingBytes, size, damaged }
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
      const session: Session = {
        next,
        entries,
        confirmedEnd: found.confirmedEnd,
        size: found.size,
        pendingBytes: found.pendingBytes,
      }
      if (found.damaged) {
        damaged.push(id)
        await keepAside(pathOf(id))
        // 一行记录都没有过，第一行也没记着编号，就当没有这个会话
        if (next === 1) {
          await removeFile(pathOf(id))
          continue
        }
        try {
          await rewrite(id, session, next, entries)
        } catch (error) {
          // 磁盘满了不挡住别的会话，下一次写的时候整个重写
          if (!isDiskFull(error)) throw error
        }
      }
      sessions.set(id, session)
    }
  })

  /** 整个重写成功后才改内存里的状态 */
  async function rewrite(
    id: string,
    session: Session,
    next: number,
    entries: Entry[],
    confirmedEnd = session.confirmedEnd,
  ) {
    const header = toLine({ version: FORMAT_VERSION, next, lastEnd: confirmedEnd })
    const content = header + entries.map((entry) => entry.line).join('')
    // 改名之后同步目录失败时，文件里已经是新内容，内存里还是旧的
    session.size = undefined
    await writeWhole(pathOf(id), content)
    const size = Buffer.byteLength(content)
    Object.assign(session, {
      next,
      confirmedEnd,
      entries,
      size,
      pendingBytes: size - Buffer.byteLength(header),
    })
    sessions.set(id, session)
  }

  return {
    damaged,

    async append(sessionId, record, lastSeq = 0) {
      checkId(sessionId)
      const snapshot = toJson('record', record)
      return queue(sessionId, async () => {
        const session = sessions.get(sessionId) ?? {
          next: 1,
          confirmedEnd: undefined,
          entries: [],
          pendingBytes: 0,
          size: undefined,
        }
        const copy = JSON.parse(snapshot) as NewRecord
        const limited = copy.kind === 'agent_message' || copy.kind === 'approval_requested'
        if (limited && session.pendingBytes >= limit) {
          throw new EdgeError('spool_full', 'the spool of this session is full')
        }
        const seq = Math.max(session.next, lastSeq + 1)
        const line = toLine({ ...copy, seq })
        const bytes = Buffer.byteLength(line)
        // 换行符不算
        if (bytes - 1 > MAX_RECORD_BYTES) throw new EdgeError('internal', 'record too long')
        // 用读的时候那套规则：写得进却读不回来的记录，重启后会被当成损坏丢掉
        if (!isDurableRecord(JSON.parse(line))) throw invalidData('record')
        const entry = entryOf(seq, line, copy)
        const { size } = session
        await guard(WHAT, async () => {
          // 这次写不成的话，下一次整个重写
          session.size = undefined
          if (size !== undefined && (await appendAt(pathOf(sessionId), line, size))) {
            session.entries.push(entry)
            session.pendingBytes += bytes
            session.size = size + bytes
          } else {
            await rewrite(sessionId, session, session.next, [...session.entries, entry])
          }
          session.next = seq + 1
        })
        return seq
      })
    },

    pending(sessionId, after = 0, limit = Infinity) {
      checkId(sessionId)
      const entries = sessions.get(sessionId)?.entries ?? []
      const start = firstAfter(entries, after)
      return entries
        .slice(start, start + limit)
        .map((entry) => JSON.parse(entry.line) as DurableRecord)
    },

    lastEndedTurn(sessionId) {
      checkId(sessionId)
      const session = sessions.get(sessionId)
      return session && latestEnd(session)
    },

    pendingCount() {
      let count = 0
      for (const session of sessions.values()) count += session.entries.length
      return count
    },

    async ack(sessionId, ackedSeq) {
      checkId(sessionId)
      return queue(sessionId, async () => {
        const session = sessions.get(sessionId)
        if (!session) return
        const start = firstAfter(session.entries, ackedSeq)
        const next = ackedSeq >= session.next ? ackedSeq + 1 : session.next
        if (start === 0 && next === session.next) return
        await guard(WHAT, () =>
          rewrite(
            sessionId,
            session,
            next,
            session.entries.slice(start),
            latestEnd(session, start),
          ),
        )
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
