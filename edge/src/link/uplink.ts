// 发给中心的都从这里出去。记录先进暂存再发，没确认的重连后重发；别的消息排在记录后面；
// 实时内容跟不上就丢。平时直接交给连接，前面有东西在等才排队，排着的写出去一样再交下一样
import { isDeepStrictEqual } from 'node:util'
import type {
  CommandResult,
  CommandsState,
  DurableRecord,
  EdgeToCenter,
  Live,
  MachineStatus,
  RecordsAck,
  SessionInfo,
  ToolDetailResult,
} from '@nerveagents/protocol'
import type { Clock } from '../clock.js'
import { codeOf } from '../errors.js'
import type { Logger } from '../log.js'
import type { InfoSink, LiveSink, RecordSink } from '../session/session-manager.js'
import { invalidates } from '../store/tool-evidence.js'
import { InvalidReceipt, type RejectApproval } from '../store/tool-journal.js'
import type { Spool, NewRecord } from '../store/spool.js'
import { MAX_RECORDS, toBatches } from './batches.js'
import type { Connection } from './connection.js'

/** 交出去了还没写完的超过这么多，就先等着 */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024
/** 超过这么多，实时内容就丢掉 */
const MAX_LIVE_BUFFERED_BYTES = 1024 * 1024

export interface Uplink extends RecordSink {
  /** 详情优先级最低，只交给原线一次。真正发出前同步复核，队满返回 false。 */
  detail(
    source: symbol,
    sessionId: string,
    signal: AbortSignal,
    build: () => ToolDetailResult | undefined,
  ): boolean
  canRead(source: symbol, sessionId: string): boolean
  toolEvidence: Spool['toolEvidence']
  readonly live: LiveSink
  readonly info: InfoSink
  /** 排在当时已有的记录后面发。没在线就丢掉，由对账补 */
  send(m: CommandResult | CommandsState | MachineStatus): void
  appendTracked: Spool['appendTracked']
  assertReady: Spool['assertReady']
  online(source: symbol): void
  /** 对账答完之后，把标题和选项补报一遍 */
  reportInfo(changing?: ReadonlySet<string>): void
  /** 指令改完选项后，驱动又报过更新的选项，就把新的排在指令结果后面 */
  reportNewerOptions(sessionId: string, sent: unknown): void
  offline(): void
  acked(m: RecordsAck, source: symbol): void
  pause(sessionId: string, source: symbol): void
  /** 这个会话已经删除：不再发它的，等 `drop` */
  gone(sessionId: string): void
  drop(sessionId: string): Promise<void>
  /** 记录都确认了，别的也都发出去了；或者到了时限、断线了 */
  settled(ms: number): Promise<void>
}

type Info = Omit<SessionInfo, 'type' | 'sessionId'>

interface Queued {
  m: CommandResult | CommandsState | MachineStatus | SessionInfo
  /** 发出去之后做什么 */
  sent?: () => void
}

/** 一条连接上的进度，断了就整个不要 */
interface Sent {
  batches: number[][]
  receipts: { ack: RecordsAck; batch: number[] }[]
  clearing: boolean
  cancel?: () => void
}
interface Reply {
  sessionId: string
  build(): ToolDetailResult | undefined
  remove(): void
}
interface Line {
  readonly details: Set<Reply>
  /** 原连接不再接受已清理会话的迟到读取。 */
  readonly removed: Set<string>
  sendingDetails: boolean
  readonly source: symbol
  readonly outstanding: Map<string, Sent>
  /** 每个会话发到了几号 */
  readonly sent: Map<string, number>
  /** 暂存里还有没发的会话，排在最前面的先发一批 */
  readonly backlog: Set<string>
  /** 别的消息，`backlog` 空了才轮到 */
  queue: Queued[]
  /** 补发一批时出了错的会话。后面的记录不能直接发，不然中间缺一段 */
  readonly failed: Set<string>
  readonly blocked: Set<string>
  /** 丢过实时内容、还没有从头报过的会话 */
  readonly dropped: Set<string>
  /** 会话的记录正在写盘时，它之后的实时内容 */
  readonly held: Map<string, Live[]>
  /** 上面有东西在等 */
  busy: boolean
}

/** 事件循环转一圈，定时器和别的连接都轮得到 */
const letOthersRun = () => new Promise<void>((resolve) => setImmediate(resolve))

export function createUplink(deps: {
  connection: Pick<Connection, 'send' | 'buffered' | 'drained'>
  spool: Spool
  rejectApproval?: RejectApproval
  /** 断线或会话作废立即取消。写入修正时先使受影响的读取失效。 */
  invalidateDetails?(sessionId?: string, record?: NewRecord): void
  /** 积压时丢过实时内容的会话，消了之后从头报一遍 */
  rewatch(sessionId: string): void
  isOpen(sessionId: string): boolean
  clock: Clock
  log: Logger
}): Uplink {
  const { connection, spool, clock, log } = deps
  /** 每个会话最新的标题和选项 */
  const infos = new Map<string, Info>()
  const deleted = new Set<string>()
  // 仅引用 append 已有的概览，覆盖调用进入异步磁盘队列到可以从暂存查询的间隙。
  const changing = new Map<string, Set<NewRecord>>()
  // 断线只解除发送限制，核实待发项之后再允许接新任务。
  let pausing = 0
  /** 每个会话有几条记录正在写盘 */
  const writing = new Map<string, number>()
  // 旧连接已经交给磁盘的确认先做完，新的连接再从实际剩余的第一条补发。
  const saving = new Set<string>()
  const retrying = new Map<string, () => void>()
  /** `settled` 还没返回的，情况变了都叫一声 */
  const settling = new Set<() => void>()
  let line: Line | undefined
  /** 交给过连接几条 */
  let given = 0
  /**
   * 正在从头报：这时的实时内容不看积压，不然自己就能造成积压，没完没了。
   * 会话正好有记录在写盘的话还是要等，写完再按平时的规矩，积压着就丢掉，之后再报一遍
   */
  let repeating = false

  const lookAgain = () => [...settling].forEach((look) => look())

  function offline(): void {
    if (line) {
      deps.invalidateDetails?.()
      for (const task of line.details) task.remove()
      for (const sent of line.outstanding.values()) sent.cancel?.()
    }
    for (const stop of retrying.values()) stop()
    retrying.clear()
    line = undefined
    lookAgain()
  }

  /** 连接不收就是断了，不等它来说 */
  function give(m: EdgeToCenter): boolean {
    const taken = connection.send(m)
    if (taken) given++
    else offline()
    return taken
  }

  function giveRecords(on: Line, sessionId: string, records: DurableRecord[]): void {
    // 文件头只描述下一个编号。只有已落盘、紧邻本批的确认才能证明前缀已处理。
    const confirmedSeq = spool.confirmed(sessionId)
    const proof = confirmedSeq > 0 && confirmedSeq === records[0]!.seq - 1 ? { confirmedSeq } : {}
    const taken = give({ type: 'records', sessionId, ...proof, records })
    if (taken) {
      on.sent.set(sessionId, records.at(-1)!.seq)
      const sent =
        on.outstanding.get(sessionId) ??
        ({ batches: [], receipts: [], clearing: false } satisfies Sent)
      sent.batches.push(records.map((r) => r.seq))
      on.outstanding.set(sessionId, sent)
    }
  }

  function giveQueued({ m, sent }: Queued): void {
    if (give(m)) sent?.()
  }

  const isFree = (on: Line) => !on.busy && connection.buffered <= MAX_BUFFERED_BYTES

  // 不占用普通发送的 busy 标记，避免一条慢查询挡住控制消息。每次让出事件循环，
  // 等已经交出的内容写完，再从队首重新取。等待期间取消会立即解除对正文的引用。
  async function sendDetails(on: Line) {
    if (on.sendingDetails || on.busy) return
    on.sendingDetails = true
    while (line === on && !on.busy && on.details.size) {
      await connection.drained()
      await letOthersRun()
      if (line !== on || on.busy) break
      if (connection.buffered > 0) continue
      const [task] = on.details
      if (!task) break
      task.remove()
      try {
        const result = task.build()
        if (result && line === on) give(result)
      } catch {
        // 详情的业务错误不记正文和异常，也不影响正常消息。
      }
    }
    on.sendingDetails = false
  }

  function canRead(source: symbol, id: string) {
    return !!line && line.source === source && !deleted.has(id) && !line.removed.has(id)
  }

  /** 一样出了错，后面的照常 */
  function attempt(step: () => void): void {
    try {
      step()
    } catch (error) {
      log.error('a step of the uplink has failed', { code: codeOf(error) })
    }
  }

  function enqueue(queued: Queued): void {
    if (!line) return
    if (isFree(line)) return attempt(() => giveQueued(queued))
    line.queue.push(queued)
    void work(line)
  }

  /** 把在等的一样一样发出去。前一样写完了才交下一样，所以内存里不超过一批 */
  async function work(on: Line): Promise<void> {
    if (on.busy) return
    on.busy = true
    while (on.backlog.size + on.queue.length + on.dropped.size > 0) {
      await connection.drained()
      // 写得快的时候上面那句不让出事件循环，几万条积压会把别的都挡住好几秒
      await letOthersRun()
      if (on !== line) return
      attempt(() => next(on))
    }
    on.busy = false
    void sendDetails(on)
    lookAgain()
  }

  /** 先是记录，再是别的消息，最后才补丢过的实时内容 */
  function next(on: Line): void {
    const [waiting] = on.backlog
    if (waiting !== undefined) return nextBatch(on, waiting)
    const queued = on.queue.shift()
    if (queued) return giveQueued(queued)
    const [sessionId] = on.dropped
    if (sessionId === undefined) return
    on.dropped.delete(sessionId)
    repeating = true
    try {
      deps.rewatch(sessionId)
    } catch (error) {
      log.error('live content not repeated', { sessionId, code: codeOf(error) })
    } finally {
      repeating = false
    }
  }

  /** 每次只发一批，剩下的排到别的会话后面：一个积压很多的不会挡住别人 */
  function nextBatch(on: Line, sessionId: string): void {
    on.backlog.delete(sessionId)
    if (on.blocked.has(sessionId)) return
    if ((saving.has(sessionId) && !on.outstanding.has(sessionId)) || retrying.has(sessionId)) return
    // 下面出了错就留在里面，等这个会话有了新的记录再试
    on.failed.add(sessionId)
    // 多要一条，才知道后面还有没有
    const left = spool.pending(sessionId, on.sent.get(sessionId), MAX_RECORDS + 1)
    const [batch = []] = toBatches(left)
    if (batch.length > 0) giveRecords(on, sessionId, batch)
    on.failed.delete(sessionId)
    if (batch.length < left.length) on.backlog.add(sessionId)
  }

  /** 已经在暂存里了。排着队的会话从暂存里读，可能在这之前就读到并且发了 */
  function stored(sessionId: string, record: DurableRecord): void {
    if (!line || deleted.has(sessionId) || record.seq <= (line.sent.get(sessionId) ?? 0)) return
    if (
      line.blocked.has(sessionId) ||
      retrying.has(sessionId) ||
      (saving.has(sessionId) && !line.outstanding.has(sessionId))
    )
      return
    if (isFree(line) && !line.failed.has(sessionId)) {
      const on = line
      // 已经写好了，发送出错不能算成写失败。下一条要从暂存里连这条一起发
      return attempt(() => {
        on.failed.add(sessionId)
        giveRecords(on, sessionId, [record])
        on.failed.delete(sessionId)
      })
    }
    line.backlog.add(sessionId)
    void work(line)
  }

  /** 会话有东西在等的时候也算积压：实时内容不能赶到它前面 */
  function isHeldUp(on: Line, sessionId: string): boolean {
    return (
      connection.buffered > MAX_LIVE_BUFFERED_BYTES ||
      on.dropped.has(sessionId) ||
      on.backlog.has(sessionId) ||
      on.queue.some(({ m }) => 'sessionId' in m && m.sessionId === sessionId)
    )
  }

  function giveLive(m: Live): void {
    if (!line) return
    if (repeating || !isHeldUp(line, m.sessionId)) return void give(m)
    line.dropped.add(m.sessionId)
    void work(line)
  }

  /** 一条记录写完了，不管成没成 */
  function written(sessionId: string): void {
    const left = writing.get(sessionId)! - 1
    if (left > 0) return void writing.set(sessionId, left)
    writing.delete(sessionId)
    const held = line?.held.get(sessionId) ?? []
    line?.held.delete(sessionId)
    held.forEach(giveLive)
    lookAgain()
  }

  function resend(id: string) {
    if (!line || deleted.has(id)) return
    line.backlog.add(id)
    void work(line)
  }

  function retry(id: string) {
    const on = line
    if (!on || deleted.has(id) || retrying.has(id)) return
    retrying.set(
      id,
      clock.after(5000, () => {
        void spool.retry(id).then(
          () => {
            if (line !== on) return
            retrying.delete(id)
            resend(id)
          },
          () => {
            if (line !== on) return
            retrying.delete(id)
            retry(id)
          },
        )
      }),
    )
  }

  async function clear(on: Line, id: string, sent: Sent): Promise<void> {
    if (sent.clearing) return
    sent.clearing = true
    saving.add(id)
    try {
      while (line === on && on.outstanding.get(id) === sent && sent.receipts.length) {
        const { ack, batch } = sent.receipts[0]!
        try {
          if (spool.confirmed(id) >= ack.ackedSeq) await spool.retry(id)
          else await spool.applyAck(ack, batch, deps.rejectApproval)
        } catch (error) {
          log.warn('confirmed records not cleared', { sessionId: id, code: codeOf(error) })
          if (line === on && on.outstanding.get(id) === sent) {
            if (error instanceof InvalidReceipt) {
              on.blocked.add(id)
              deps.invalidateDetails?.(id)
              on.outstanding.delete(id)
              return
            }
            sent.cancel = clock.after(5000, () => {
              sent.clearing = false
              void clear(on, id, sent)
            })
          }
          return
        }
        sent.receipts.shift()
      }
      sent.clearing = false
    } finally {
      saving.delete(id)
      if (line !== on) {
        if (spool.paused().includes(id)) retry(id)
        else resend(id)
      }
      lookAgain()
    }
  }

  /** 都交出去了，记录也都写了盘、确认了。断线了就没有什么可等 */
  function isSettled(): boolean {
    const open = [...writing.keys(), ...spool.sessions(), ...spool.paused()].some(
      (id) => !deleted.has(id),
    )
    return pausing === 0 && (!line || !(line.busy || open))
  }

  function gone(sessionId: string): void {
    deleted.add(sessionId)
    line?.removed.add(sessionId)
    deps.invalidateDetails?.(sessionId)
    if (line) for (const reply of line.details) if (reply.sessionId === sessionId) reply.remove()
    infos.delete(sessionId)
    // 删掉之后编号从头来，等着的不能再用
    retrying.get(sessionId)?.()
    retrying.delete(sessionId)
    line?.outstanding.get(sessionId)?.cancel?.()
    line?.outstanding.delete(sessionId)
    line?.blocked.delete(sessionId)
    if (line) {
      for (const waiting of [line.backlog, line.dropped, line.held]) waiting.delete(sessionId)
      line.queue = line.queue.filter(({ m }) => !('sessionId' in m) || m.sessionId !== sessionId)
    }
    lookAgain()
  }

  const append: Spool['append'] = async (sessionId, record, lastSeq) => {
    const original = structuredClone(record)
    if (
      original.kind === 'tool_update' ||
      original.kind === 'tool_call' ||
      original.kind === 'turn_end'
    ) {
      const changes = changing.get(sessionId) ?? new Set()
      changes.add(original)
      changing.set(sessionId, changes)
      deps.invalidateDetails?.(sessionId, original)
    }
    writing.set(sessionId, (writing.get(sessionId) ?? 0) + 1)
    try {
      const seq = await spool.append(sessionId, original, lastSeq)
      if (seq > spool.confirmed(sessionId)) stored(sessionId, { ...original, seq })
      return seq
    } catch (error) {
      if (spool.paused().includes(sessionId)) retry(sessionId)
      throw error
    } finally {
      const changes = changing.get(sessionId)
      if (changes?.delete(original) && !changes.size) changing.delete(sessionId)
      written(sessionId)
    }
  }
  return {
    append,
    canRead,
    toolEvidence(q) {
      const id = q.sessionId
      const local = spool.toolEvidence(q)
      const sent = line?.outstanding.get(id)
      // 拒收不能等清队成功才生效。若进度已轮换，最后一条待发修正也可能
      // 刚被清掉，须等此批回执完整收尾。旧连接仍在清队时同样拒读。
      if (
        !line ||
        line.blocked.has(id) ||
        retrying.has(id) ||
        (saving.has(id) && (!sent?.clearing || !local.latest)) ||
        sent?.receipts.some(({ ack }) => ack.rejected?.length)
      )
        local.blocked = true
      for (const record of changing.get(id) ?? []) if (invalidates(q, record)) local.blocked = true
      return local
    },
    detail(source, sessionId, signal, build) {
      const on = line
      // 两项正文，加两个忙碌或失败响应。再多直接丢弃，中心自有总时限。
      if (!on || !canRead(source, sessionId) || signal.aborted || on.details.size >= 4) return false
      const reply: Reply = {
        sessionId,
        build,
        remove() {
          on.details.delete(reply)
          signal.removeEventListener('abort', reply.remove)
        },
      }
      on.details.add(reply)
      signal.addEventListener('abort', reply.remove, { once: true })
      void sendDetails(on)
      return true
    },
    assertReady: (id) => spool.assertReady(id),
    async appendTracked(sessionId, record, lastSeq) {
      if (!record.eventId) throw new Error('missing event identity')
      return append(sessionId, record, lastSeq)
    },

    live: {
      emit(sessionId, turnId, event) {
        if (!line || deleted.has(sessionId)) return
        const m: Live = { type: 'live', sessionId, turnId, event }
        if (!writing.has(sessionId)) return giveLive(m)
        // 每条记录后面都紧跟着实时内容。写盘只要几毫秒，不当作积压丢掉：
        // 重报只有还在进行的，刚好这时做完的工具，网页会一直以为没做完
        const held = line.held.get(sessionId)
        if (held) held.push(m)
        else line.held.set(sessionId, [m])
      },
    },

    info: {
      emit(sessionId, changed) {
        if (deleted.has(sessionId)) return
        infos.set(sessionId, { ...infos.get(sessionId), ...changed })
        enqueue({ m: { type: 'session_info', sessionId, ...changed } })
      },
    },

    send: (m) => enqueue({ m }),

    online(source) {
      if (line) offline()
      const waiting = spool.sessions().filter((sessionId) => !deleted.has(sessionId))
      line = {
        source,
        details: new Set(),
        removed: new Set(),
        sendingDetails: false,
        outstanding: new Map(),
        sent: new Map(),
        backlog: new Set(waiting),
        queue: [],
        failed: new Set(),
        blocked: new Set(),
        dropped: new Set(),
        held: new Map(),
        busy: false,
      }
      for (const id of spool.paused()) retry(id)
      void work(line)
    },

    reportInfo(changing) {
      for (const [sessionId, info] of infos) {
        const sent = () => {
          // 排队的时候又变了的，新的那条也可能送不到，要留着
          const isLatest = infos.get(sessionId) === info
          // 即使适配器已经关了，改选项的结果还在写盘，稍后也可能要用最新的选项纠正它
          if (isLatest && !changing?.has(sessionId) && !deps.isOpen(sessionId))
            infos.delete(sessionId)
        }
        enqueue({ m: { type: 'session_info', sessionId, ...info }, sent })
      }
    },

    reportNewerOptions(sessionId, sent) {
      const options = infos.get(sessionId)?.options
      if (options && !isDeepStrictEqual(options, sent)) {
        enqueue({ m: { type: 'session_info', sessionId, options } })
      }
    },

    offline,

    pause(sessionId, source) {
      const on = line
      if (
        !on ||
        source !== on.source ||
        on.blocked.has(sessionId) ||
        !on.outstanding.get(sessionId)?.batches.length
      )
        return
      on.blocked.add(sessionId)
      deps.invalidateDetails?.(sessionId)
      pausing++
      const through = on.sent.get(sessionId)!
      void spool
        .requireVerification(sessionId, through)
        .catch((error: unknown) => {
          log.warn('session pause not stored', { sessionId, code: codeOf(error) })
          if (spool.paused().includes(sessionId)) retry(sessionId)
        })
        .finally(() => {
          pausing--
          lookAgain()
        })
      log.warn('record conflict, session sync paused', { sessionId })
    },

    acked(m, source) {
      const { sessionId, ackedSeq } = m
      const on = line
      if (
        !source ||
        !on ||
        source !== on.source ||
        deleted.has(sessionId) ||
        on.blocked.has(sessionId)
      )
        return
      const sent = on.sent.get(sessionId)
      if (sent === undefined) return
      if (ackedSeq > sent) {
        log.warn('the center has confirmed more than was sent', { sessionId, ackedSeq, sent })
        return
      }
      const pending = on.outstanding.get(sessionId)
      const batch = pending?.batches[0]
      if (!pending || !batch || batch.at(-1) !== ackedSeq) return
      pending.batches.shift()
      pending.receipts.push({ ack: structuredClone(m), batch })
      void clear(on, sessionId, pending)
    },

    gone,

    async drop(sessionId) {
      gone(sessionId)
      await spool.drop(sessionId)
      deleted.delete(sessionId)
      line?.sent.delete(sessionId)
    },

    settled(ms) {
      return new Promise((resolve) => {
        const finish = () => {
          cancel()
          settling.delete(look)
          resolve()
        }
        const look = () => {
          if (!isSettled()) return
          const before = given
          // 最后交出去的也要写完。等的时候可能又有新的
          void connection.drained().then(() => {
            if (isSettled() && given === before) finish()
            else look()
          })
        }
        const cancel = clock.after(ms, finish)
        settling.add(look)
        look()
      })
    },
  }
}
