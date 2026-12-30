// 中心还没确认的记录。每个会话一个文件，逐行 JSON：第一行是格式版本、下一个编号和最近已确认的结尾对应的回合编号，之后一行一条记录
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  DurableRecord,
  RecordsAck,
  RecordRejection,
  ToolDetailRead,
} from '@nerveagents/protocol'
import { invalidates, toolEvidence, type ToolRecord } from './tool-evidence.js'
import { isDurableRecord } from '@nerveagents/protocol/validate'
import {
  ToolJournal,
  full,
  reserveBytes,
  uncertain,
  type RejectApproval,
  type Progress,
  RESERVE_BYTES,
  MAX_RECORD_BYTES,
} from './tool-journal.js'
import { countItems, MAX_LIST_ITEMS } from '../list-items.js'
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
  syncDir,
  syncFile,
  writeWhole,
} from './files.js'

const FORMAT_VERSION = 1
const LIMIT_BYTES = 16 * 1024 * 1024
/** 一条记录的上限。只在写的时候查：以前写下的更长的照样读 */
const MAX_BODY_BYTES = 1024 * 1024
const WHAT = 'spool file'

type WithoutSeq<T> = T extends unknown ? Omit<T, 'seq'> : never
export type NewRecord = WithoutSeq<DurableRecord>

export interface Spool {
  append(sessionId: string, record: NewRecord, lastSeq?: number): Promise<number>
  /** 新模式从第一次写入开始携带 eventId，失败重试须交回原来的记录。 */
  appendTracked(sessionId: string, record: NewRecord, lastSeq?: number): Promise<number>
  toolEvidence(q: ToolDetailRead): ReturnType<typeof toolEvidence>
  progress(sessionId: string, turnId: string): Progress[]
  confirmed(sessionId: string): number
  rejections(sessionId: string): RecordRejection[]
  applyAck(ack: RecordsAck, batch: readonly number[], reject?: RejectApproval): Promise<void>
  retry(sessionId: string): Promise<void>
  /** 本连接发出后收到冲突。换线仍须逐项确认到此处才可再接活。 */
  requireVerification(sessionId: string, through: number): Promise<void>
  paused(): string[]
  /** 恢复未完、或没有最低收尾余量时不开始新工作。 */
  assertReady(sessionId: string): void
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
  tool?: ToolRecord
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

function entryOf(seq: number, line: string, record: DurableRecord): Entry {
  // 只引用已校验的内部快照，不留额外的命令、审批或消息正文。
  if (record.kind === 'turn_end') return { seq, line, end: record.turnId }
  if (
    record.kind === 'tool_call' ||
    record.kind === 'tool_update' ||
    record.kind === 'tool_scope' ||
    record.kind === 'tool_tracking'
  )
    return { seq, line, tool: record }
  return { seq, line }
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

  const journals = new Map<string, ToolJournal>()
  const broken = new Set<string>()
  const paused = new Set<string>()
  const verifying = new Map<string, number>()
  const waiting = new Map<string, { bytes: number; count: number }>()
  const halted = (id: string) => {
    if (broken.has(id)) throw uncertain()
  }
  const journal = (id: string) => {
    let found = journals.get(id)
    if (!found) journals.set(id, (found = new ToolJournal(dir, id)))
    return found
  }
  const empty = (): Session => ({
    next: 1,
    entries: [],
    confirmedEnd: undefined,
    pendingBytes: 0,
    size: undefined,
  })

  await guard(WHAT, async () => {
    const states = new Set(await openDir(dir, 'txn'))
    const progress = await openDir(dir, 'progress')
    for (const id of progress) if (!states.has(id)) broken.add(id)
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
      if (
        states.has(id) ||
        broken.has(id) ||
        entries.some((e) => (JSON.parse(e.line) as DurableRecord).eventId)
      ) {
        if (found.damaged || !states.has(id)) broken.add(id)
        sessions.set(id, session)
        continue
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
    for (const id of states) {
      if (broken.has(id)) continue
      const store = journal(id)
      try {
        await store.open()
        const session = sessions.get(id)
        if (!session && (!store.reserved || store.confirmed)) throw uncertain()
        const records = session?.entries.map((e) => JSON.parse(e.line) as DurableRecord) ?? []
        store.validate(records)
        if (session) {
          session.next = Math.max(session.next, store.confirmed + 1)
          session.confirmedEnd = store.confirmedEnd ?? session.confirmedEnd
        }
      } catch {
        broken.add(id)
        continue
      }
      try {
        await resume(id)
      } catch (error) {
        if (isDiskFull(error)) paused.add(id)
        else {
          paused.delete(id)
          broken.add(id)
        }
      }
    }
    damaged.push(...broken)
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

  async function put(id: string, session: Session, record: DurableRecord, tracked: boolean) {
    const { seq } = record
    const line = toLine(record)
    const bytes = Buffer.byteLength(line)
    const entry = entryOf(seq, line, record)
    const { size } = session
    session.size = undefined
    if (size !== undefined && (await appendAt(pathOf(id), line, size))) {
      if (tracked) await syncDir(dir)
      session.entries.push(entry)
      session.pendingBytes += bytes
      session.size = size + bytes
    } else {
      await rewrite(id, session, session.next, [...session.entries, entry])
    }
    session.next = seq + 1
  }

  async function clear(id: string, session: Session, seq: number) {
    const start = firstAfter(session.entries, seq)
    const next = Math.max(seq + 1, session.next)
    if (!start && next === session.next) return
    await rewrite(id, session, next, session.entries.slice(start), latestEnd(session, start))
  }
  function prefix(session: Session, count: number) {
    return session.entries.slice(0, count).map((e) => JSON.parse(e.line) as DurableRecord)
  }

  async function resume(id: string) {
    halted(id)
    const store = journals.get(id)
    if (!store) return
    const session = sessions.get(id) ?? empty()
    try {
      await store.resume(
        async (record) => {
          const last = session.entries.at(-1)
          if (last?.seq === record.seq) {
            if (last.line !== toLine(record)) throw uncertain()
            await syncFile(pathOf(id))
            await syncDir(dir)
          } else {
            if (record.seq < session.next) throw uncertain()
            await put(id, session, record, true)
          }
        },
        (n) => prefix(session, n),
      )
      const through = verifying.get(id)
      if (through !== undefined) {
        await store.requireVerification(through)
        if (verifying.get(id) === through) verifying.delete(id)
      }
      if (store.confirmed) await clear(id, session, store.confirmed)
      paused.delete(id)
    } catch (error) {
      paused.add(id)
      throw error
    }
  }

  // 入口在入队前定格原件并限制还没轮到写的对象，防止慢盘导致内存无限增长。
  async function append(
    id: string,
    record: NewRecord,
    lastSeq = 0,
    tracked = record.eventId !== undefined,
  ) {
    checkId(id)
    const snapshot = toJson('record', record)
    const size = Buffer.byteLength(snapshot)
    if (size > MAX_RECORD_BYTES) throw new EdgeError('internal', 'record too long')
    const debt = waiting.get(id) ?? { count: 0, bytes: 0 }
    if (debt.count >= 256 || debt.bytes + size > LIMIT_BYTES) throw full()
    waiting.set(id, debt)
    debt.count++
    debt.bytes += size
    try {
      return await queue(id, async () => {
        await guard(WHAT, () => resume(id))
        const session = sessions.get(id) ?? empty()
        const seq = Math.max(session.next, lastSeq + 1)
        const item: unknown = { ...(JSON.parse(snapshot) as NewRecord), seq }
        if (
          !isDurableRecord(item) ||
          countItems(item) + 1 > MAX_LIST_ITEMS ||
          seq >= Number.MAX_SAFE_INTEGER
        )
          throw invalidData('record')
        const bytes = Buffer.byteLength(toLine(item))
        if (bytes - 1 > MAX_RECORD_BYTES) throw new EdgeError('internal', 'record too long')
        if (tracked) {
          if (
            !item.eventId ||
            Buffer.byteLength(
              JSON.stringify(item.kind === 'agent_message' ? item.body.text : item.body),
            ) > MAX_BODY_BYTES
          )
            throw invalidData('record')
          const store = journal(id)
          const known = store.duplicate(item)
          if (known !== undefined) return known
          const headroom = Math.min(reserveBytes(item), Math.floor(limit / 16))
          if (session.pendingBytes + bytes > limit - headroom) throw full()
          await guard(WHAT, async () => {
            try {
              await store.reserve(item)
              await resume(id)
            } catch (error) {
              if (store.unfinished) paused.add(id)
              throw error
            }
          })
        } else {
          const limited = item.kind === 'agent_message' || item.kind === 'approval_requested'
          if (limited && session.pendingBytes >= limit) throw full()
          await guard(WHAT, () => put(id, session, item, false))
        }
        return seq
      })
    } finally {
      debt.bytes -= size
      if (!--debt.count) waiting.delete(id)
    }
  }

  // 恢复进度尚未同步的最后一条既不能当成结尾，也不能补发。
  function visible(id: string, session: Session) {
    if (broken.has(id)) return 0
    const pending = journals.get(id)?.reserved
    return session.entries.length - (pending && session.entries.at(-1)?.seq === pending.seq ? 1 : 0)
  }
  return {
    damaged,
    append: (id, record, lastSeq) => append(id, record, lastSeq),
    appendTracked: (id, record, lastSeq) => append(id, record, lastSeq, true),
    toolEvidence(q) {
      const id = q.sessionId
      checkId(id)
      halted(id)
      const store = journals.get(id)
      if (
        verifying.has(id) ||
        paused.has(id) ||
        store?.blocked ||
        (store?.reserved && invalidates(q, store.reserved))
      )
        throw uncertain()
      const entries = sessions.get(id)?.entries ?? []
      return store?.evidence(q, entries) ?? toolEvidence(q, [], entries, new Set())
    },
    progress(id, turnId) {
      halted(id)
      return journals.get(id)?.progress(turnId) ?? []
    },
    confirmed: (id) => journals.get(id)?.confirmed ?? 0,
    rejections: (id) => journals.get(id)?.rejected ?? [],
    paused: () => [...paused],
    assertReady(id) {
      checkId(id)
      halted(id)
      const store = journals.get(id)
      if (verifying.has(id) || paused.has(id) || store?.unfinished || store?.blocked)
        throw uncertain()
      if (
        (sessions.get(id)?.pendingBytes ?? 0) >=
        limit - Math.min(RESERVE_BYTES, Math.floor(limit / 16))
      )
        throw full()
    },
    async requireVerification(id, through) {
      checkId(id)
      halted(id)
      const store = journal(id)
      if (through <= store.confirmed) return
      if (!sessions.get(id)?.entries.some((entry) => entry.seq === through)) throw uncertain()
      // 先同步封住接活入口，再按原队列顺序持久化。失败的请求随下次恢复重试。
      verifying.set(id, Math.max(verifying.get(id) ?? 0, through))
      await queue(id, () => guard(WHAT, () => resume(id)))
    },
    async retry(id) {
      checkId(id)
      return queue(id, () => guard(WHAT, () => resume(id)))
    },
    async applyAck(input, sent, reject) {
      const ack = structuredClone(input)
      const batch = [...sent]
      const id = ack.sessionId
      checkId(id)
      return queue(id, () =>
        guard(WHAT, async () => {
          halted(id)
          const session = sessions.get(id)
          if (!session || !batch.length || batch.length > 500) throw uncertain()
          const store = journal(id)
          // 本批第一个号也要对上，不能用更大的确认越过未处理的拒收。
          if (session.entries[0]?.seq !== batch[0]) throw uncertain()
          await resume(id)
          if (store.confirmed === ack.ackedSeq) return
          try {
            await store.receive(ack, batch, prefix(session, batch.length), reject)
            await resume(id)
          } catch (error) {
            if (store.unfinished) paused.add(id)
            throw error
          }
        }),
      )
    },
    pending(id, after = 0, limit = Infinity) {
      checkId(id)
      const session = sessions.get(id)
      if (!session) return []
      const start = firstAfter(session.entries, after)
      return session.entries
        .slice(start, Math.min(start + limit, visible(id, session)))
        .map((e) => JSON.parse(e.line) as DurableRecord)
    },
    lastEndedTurn(id) {
      checkId(id)
      halted(id)
      const session = sessions.get(id)
      return session && latestEnd(session, visible(id, session))
    },
    pendingCount() {
      let count = 0
      for (const [id, s] of sessions) count += broken.has(id) ? s.entries.length : visible(id, s)
      return count
    },
    async ack(id, seq) {
      checkId(id)
      return queue(id, async () => {
        halted(id)
        if (journals.has(id)) throw uncertain()
        const session = sessions.get(id)
        if (session) await guard(WHAT, () => clear(id, session, seq))
      })
    },
    async drop(id) {
      checkId(id)
      return queue(id, async () => {
        const session = sessions.get(id)
        if (session) session.size = undefined
        await guard(WHAT, async () => {
          await removeFile(pathOf(id))
          if (journals.has(id) || broken.has(id)) await journal(id).remove()
        })
        journals.delete(id)
        verifying.delete(id)
        paused.delete(id)
        broken.delete(id)
        sessions.delete(id)
      })
    },
    sessions: () =>
      [...sessions].filter(([id, s]) => visible(id, s) > 0 && !paused.has(id)).map(([id]) => id),
  }
}
