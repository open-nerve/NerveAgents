import { randomUUID } from 'node:crypto'
import type { ToolTrackingRecord, ToolUpdateRecord } from '@nerveagents/protocol'
import type { ToolActivity } from '../driver/types.js'
import type { Clock } from '../clock.js'
import { codeOf } from '../errors.js'
import type { Logger } from '../log.js'
import { RETRY_MS, type RecordSink } from './turn.js'

type Previous = Pick<ToolActivity, 'summary' | 'executionId' | 'ref'> & {
  turnId: string
  gapQueued?: true
}
type Update = Omit<ToolUpdateRecord, 'seq'> | Omit<ToolTrackingRecord, 'seq'>
const LIMIT = 1024
const terminal = (s: string) => s === 'succeeded' || s === 'failed' || s === 'cancelled'

/** 驱动仅在有限的窗口内发出已核实的迟到事件。只记落盘后的行，不保存详情和过期会话对象。 */
export class LateResults {
  private readonly rows = new Map<string, Previous>()
  private readonly queue: Update[] = []
  private writing: Promise<void> | undefined
  private stopRetry: (() => void) | undefined
  private closed = false

  constructor(
    private readonly id: string,
    private readonly deps: { records: RecordSink; clock: Clock; log: Logger },
    private readonly idle: () => void,
  ) {}

  remember(turnId: string, { callKey, summary, executionId, ref }: ToolActivity) {
    this.rows.delete(callKey)
    this.rows.set(callKey, { turnId, summary, executionId, ref })
    if (this.rows.size > LIMIT) this.rows.delete(this.rows.keys().next().value!)
  }

  get stalled() {
    return !!this.stopRetry
  }
  get busy() {
    return this.queue.length > 0
  }

  receive(event: ToolActivity) {
    if (this.closed || event.replayed || event.first || !event.late) return
    const { callKey, ref, summary, executionId } = event
    const old = this.rows.get(callKey)
    if (!old || old.executionId !== executionId || old.ref.state === 'conflict') return
    const original = old.ref
    if (
      original.scopeId !== ref.scopeId ||
      original.threadId !== ref.threadId ||
      original.itemId !== ref.itemId ||
      original.itemType !== ref.itemType ||
      (ref.nativeTurnId !== undefined && ref.nativeTurnId !== original.nativeTurnId)
    )
      return
    const conflict = ref.state === 'conflict' && ref.bindingVersion > original.bindingVersion
    const result =
      old.summary.status === 'unknown' && terminal(summary.status) && ref.state !== 'conflict'
    if (!conflict && !result) return
    if (conflict) old.ref = { ...original, state: 'conflict', bindingVersion: ref.bindingVersion }
    if (result) old.summary = { ...old.summary, status: summary.status }
    this.queue.push({
      kind: 'tool_update',
      turnId: old.turnId,
      at: new Date(this.deps.clock.now()).toISOString(),
      eventId: randomUUID(),
      body: { callKey, ref: old.ref, summary: old.summary },
    })
    if (conflict && event.countUncertain && !old.gapQueued) {
      // 同回合余下的引用共用一个缺口。跟随迟到窗口淘汰，不另存回合清单。
      for (const row of this.rows.values()) if (row.turnId === old.turnId) row.gapQueued = true
      this.queue.push({
        kind: 'tool_tracking',
        turnId: old.turnId,
        at: new Date(this.deps.clock.now()).toISOString(),
        eventId: randomUUID(),
        body: { mode: 'incomplete' },
      })
    }
    this.drain()
  }

  private drain() {
    if (this.writing || this.stopRetry || this.closed) return
    this.writing = this.write().finally(() => {
      this.writing = undefined
      if (this.busy) this.drain()
      else this.idle()
    })
  }

  private async write() {
    while (this.queue.length) {
      try {
        await this.deps.records.append(this.id, this.queue[0]!)
        this.queue.shift()
      } catch (error) {
        this.deps.log.warn('late result not stored', { sessionId: this.id, code: codeOf(error) })
        if (!this.closed) {
          this.stopRetry = this.deps.clock.after(RETRY_MS, () => {
            this.stopRetry = undefined
            this.drain()
          })
        }
        return
      }
    }
  }
  async close() {
    this.closed = true
    this.stopRetry?.()
    // 关闭只拒绝新的事件。让已排队的结果按序写完，磁盘故障时最后重试一次。
    await this.writing
    if (this.busy) await this.write()
  }
}
