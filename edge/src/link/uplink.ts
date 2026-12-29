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
} from '@nerveagents/protocol'
import type { Clock } from '../clock.js'
import { codeOf } from '../errors.js'
import type { Logger } from '../log.js'
import type { InfoSink, LiveSink, RecordSink } from '../session/session-manager.js'
import type { Spool } from '../store/spool.js'
import { MAX_RECORDS, toBatches } from './batches.js'
import type { Connection } from './connection.js'

/** 交出去了还没写完的超过这么多，就先等着 */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024
/** 超过这么多，实时内容就丢掉 */
const MAX_LIVE_BUFFERED_BYTES = 1024 * 1024

export interface Uplink extends RecordSink {
  readonly live: LiveSink
  readonly info: InfoSink
  /** 排在当时已有的记录后面发。没在线就丢掉，由对账补 */
  send(m: CommandResult | CommandsState | MachineStatus): void
  online(): void
  /** 对账答完之后，把标题和选项补报一遍 */
  reportInfo(changing?: ReadonlySet<string>): void
  /** 指令改完选项后，驱动又报过更新的选项，就把新的排在指令结果后面 */
  reportNewerOptions(sessionId: string, sent: unknown): void
  offline(): void
  acked(m: RecordsAck): void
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
interface Line {
  /** 每个会话发到了几号 */
  readonly sent: Map<string, number>
  /** 暂存里还有没发的会话，排在最前面的先发一批 */
  readonly backlog: Set<string>
  /** 别的消息，`backlog` 空了才轮到 */
  queue: Queued[]
  /** 补发一批时出了错的会话。后面的记录不能直接发，不然中间缺一段 */
  readonly failed: Set<string>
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
  /** 每个会话有几条记录正在写盘 */
  const writing = new Map<string, number>()
  /** 正在从暂存里清掉确认过的会话。值是这期间又确认到了几号，0 是没有 */
  const clearing = new Map<string, number>()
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
    const taken = give({ type: 'records', sessionId, records })
    if (taken) on.sent.set(sessionId, records.at(-1)!.seq)
  }

  function giveQueued({ m, sent }: Queued): void {
    if (give(m)) sent?.()
  }

  const isFree = (on: Line) => !on.busy && connection.buffered <= MAX_BUFFERED_BYTES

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

  /** 每清一次都要重写整个文件。所以一个会话同时只清一次，这期间来的只留最大的，接着清 */
  async function clear(sessionId: string, ackedSeq: number): Promise<void> {
    const waiting = clearing.get(sessionId)
    if (waiting !== undefined) {
      return void clearing.set(sessionId, Math.max(waiting, ackedSeq))
    }
    for (let seq = ackedSeq; seq > 0; seq = clearing.get(sessionId)!) {
      clearing.set(sessionId, 0)
      try {
        await spool.ack(sessionId, seq)
      } catch (error) {
        log.warn('confirmed records not cleared', { sessionId, code: codeOf(error) })
      }
    }
    clearing.delete(sessionId)
    lookAgain()
  }

  /** 都交出去了，记录也都写了盘、确认了。断线了就没有什么可等 */
  function isSettled(): boolean {
    const open = [...writing.keys(), ...spool.sessions()].some((id) => !deleted.has(id))
    return !line || !(line.busy || open)
  }

  function gone(sessionId: string): void {
    deleted.add(sessionId)
    infos.delete(sessionId)
    // 删掉之后编号从头来，等着的不能再用
    if (clearing.has(sessionId)) clearing.set(sessionId, 0)
    if (line) {
      for (const waiting of [line.backlog, line.dropped, line.held]) waiting.delete(sessionId)
      line.queue = line.queue.filter(({ m }) => !('sessionId' in m) || m.sessionId !== sessionId)
    }
    lookAgain()
  }

  return {
    async append(sessionId, record, lastSeq) {
      writing.set(sessionId, (writing.get(sessionId) ?? 0) + 1)
      try {
        const seq = await spool.append(sessionId, record, lastSeq)
        stored(sessionId, { ...record, seq })
        return seq
      } finally {
        written(sessionId)
      }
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

    online() {
      const waiting = spool.sessions().filter((sessionId) => !deleted.has(sessionId))
      line = {
        sent: new Map(),
        backlog: new Set(waiting),
        queue: [],
        failed: new Set(),
        dropped: new Set(),
        held: new Map(),
        busy: false,
      }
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

    acked({ sessionId, ackedSeq }) {
      const sent = line?.sent.get(sessionId)
      if (sent === undefined || deleted.has(sessionId)) return
      if (ackedSeq > sent) {
        log.warn('the center has confirmed more than was sent', { sessionId, ackedSeq, sent })
      }
      // 没发过的中心不可能有，不能跟着清掉
      void clear(sessionId, Math.min(ackedSeq, sent))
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
