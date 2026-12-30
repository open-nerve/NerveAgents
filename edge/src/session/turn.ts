// 一个回合，从消息交给 agent 起，到结尾写成为止
import { randomUUID } from 'node:crypto'
import type {
  ActivityEvent,
  ApprovalResolvedBody,
  ErrorCode,
  LiveEvent,
  PromptParams,
  TurnEndBody,
  Usage,
} from '@nerveagents/protocol'
import type { Clock } from '../clock.js'
import type { DriverEvent, DriverSession, ToolActivity } from '../driver/types.js'
import { codeOf, EdgeError } from '../errors.js'
import type { Fields, Logger } from '../log.js'
import type { RunningTurns } from '../store/running-turns.js'
import type { NewRecord } from '../store/spool.js'
import { PendingApprovals, type Approval } from './approvals.js'
import { Assembler, type Message } from './assembler.js'
import { clean, limitApproval } from './limits.js'
import { ToolRecords, type Change } from './tool-records.js'

/** 磁盘出错后隔这么久再试 */
export const RETRY_MS = 5000

// 限制进入磁盘串行队列之前的积压。并发待审批数也要留足全部失效的收尾空间。
const MAX_QUEUED = 256
const MAX_BYTES = 16 * 1024 * 1024
const notPending = () => new EdgeError('approval_not_pending', 'the approval is not pending')

/** 一条记录为什么写不进去，对应提示里的说明 */
const FAILURES = {
  spool_full: 'too many records are waiting for the center, the turn was stopped',
  storage_error: 'records could not be written to the disk, the turn was stopped',
  internal: 'a request for approval could not be recorded, the turn was stopped',
}
type Failure = keyof typeof FAILURES

/** 暂存直接满足它 */
export interface RecordSink {
  assertReady?(sessionId: string): void
  append(sessionId: string, record: NewRecord, lastSeq?: number): Promise<number>
}

export interface TurnDeps {
  records: RecordSink
  runningTurns: RunningTurns
  clock: Clock
  log: Logger
  cancelGraceMs: number
  live(event: LiveEvent): void
  /** agent 不理会取消。关掉适配器，事件断了之后会调 `adapterGone` */
  closeAdapter(): void
  /** 结尾写成了，可以开始下一个回合 */
  ended(): void
  /** 仅在该行可靠落盘后，给会话登记迟到结果的原身份。 */
  remember?(row: ToolActivity): void
}

type WithoutEnvelope<T> = T extends unknown ? Omit<T, 'turnId' | 'at' | 'eventId'> : never

export const isCount = (value: number) => Number.isSafeInteger(value) && value >= 0

const validUsage = (usage: Usage | undefined) =>
  usage && [usage.inputTokens, usage.outputTokens, usage.totalTokens].every(isCount)

/** 结尾和审批的结果不能没有。去掉可省的内容，只留下一定合协议的；没有可去掉的返回 undefined */
function bareEnding(record: NewRecord): NewRecord | undefined {
  const { kind, body } = record
  if (kind === 'turn_end' && Object.keys(body).length > 1) {
    return { ...record, body: { reason: body.reason } }
  }
  // `answered` 必须带着选项编号，不带编号的只有 `expired`
  if (kind === 'approval_resolved' && body.outcome === 'answered') {
    return { ...record, body: { approvalId: body.approvalId, outcome: 'expired' } }
  }
  return undefined
}

export class Turn {
  readonly turnId: string
  /** 有记录因为磁盘出错还没写进去 */
  stuck = false
  /** 这个回合再也不会写任何东西 */
  readonly settled: Promise<void>

  private readonly sessionId: string
  private readonly lastSeq: number
  private readonly startedAt: number
  private readonly texts = new Assembler()
  private readonly approvals = new PendingApprovals()
  /** 没结束的工具调用 */
  private readonly tools = new Set<string>()
  private readonly tracking: ToolRecords | undefined
  private queued = 0
  private queuedBytes = 0
  /** 不再接收新事件。已经入队的前缀仍须写完，随后持久化缺口。 */
  private halted = false
  private incomplete = false
  /** 前一条写完才写下一条 */
  private writes: Promise<void> = Promise.resolve()
  private settle: () => void = () => {}
  private cancelling = false
  /** 适配器是我们关掉的，回合按这个原因结束 */
  private forced: 'cancelled' | 'interrupted' | undefined
  /** agent 那边结束了，或者不用再管了；之后的事件都不要 */
  private over = false
  /** 剩下的都不写了 */
  private abandoned = false
  private lastTry = false
  private toldFull = false
  private stopGrace: () => void = () => {}
  private wake: () => void = () => {}

  constructor(
    private readonly deps: TurnDeps,
    private readonly agent: DriverSession,
    params: PromptParams,
    executionId?: string,
  ) {
    if (executionId) this.tracking = new ToolRecords(executionId)
    this.sessionId = params.sessionId
    this.turnId = params.turnId
    this.lastSeq = params.lastSeq
    this.startedAt = deps.clock.monotonic()
    this.settled = new Promise((resolve) => (this.settle = resolve))
  }

  handle(event: DriverEvent): void {
    if (this.over) return
    if (this.halted && event.type !== 'turn_end' && event.type !== 'approval_withdrawn') return
    if (this.tracking && 'replayed' in event && event.replayed) return
    switch (event.type) {
      case 'message_delta': {
        const piece = this.texts.add(event.messageId, event.text)
        if (piece) this.deps.live(piece)
        return
      }
      case 'message_done': {
        const message = this.texts.finish(event.messageId)
        if (message) this.writeMessage(message)
        return
      }
      case 'activity':
        return this.showActivity(event)
      case 'approval_requested':
        return this.requestApproval(event)
      case 'approval_unreadable':
        return this.refuseApproval()
      case 'approval_withdrawn': {
        const approval = this.approvals.findNative(event.approvalNativeId)
        if (approval) void this.resolveApproval(approval, { outcome: 'expired' })
        return
      }
      case 'turn_end': {
        const { reason, usage, message } = event
        // 适配器是我们关掉的：审批被回了取消、连接要断了，它这时说的结果都是关出来的
        if (this.forced) return this.end({ reason: this.forced })
        return this.end({
          reason,
          ...(usage && validUsage(usage) && { usage }),
          ...(message !== undefined && { message: clean(message) }),
        })
      }
    }
  }

  /** 没说完的文字和没结束的工具调用，给刚开始看的人 */
  unfinished(): LiveEvent[] {
    return this.over
      ? []
      : [...this.texts.unfinished(), ...(this.tools.size ? [this.activity()] : [])]
  }

  /** 首批事件暂存溢出或慢盘积压。不能在一次缺失之后把后续更新当作一条新调用。 */
  recordingFailed(alreadyCancelled = false): void {
    if (!this.tracking || this.halted) return
    this.halted = true
    this.queue(() => this.markIncomplete('spool_full'))
    this.cancel(alreadyCancelled)
  }

  /** 让 agent 停下，过了时限就关掉适配器。已经在取消或者已经结束的，返回 false */
  cancel(alreadyCancelled = false): boolean {
    if (this.over || this.cancelling) return false
    this.cancelling = true
    this.stopGrace = this.deps.clock.after(this.deps.cancelGraceMs, () => {
      this.log('warn', 'the agent ignored the cancel')
      this.forceEnd('cancelled')
      this.deps.closeAdapter()
    })
    if (!alreadyCancelled) this.agent.cancel()
    return true
  }

  // 卡的产品编号每次申请都新建。核对和停止在同一次回调内，不取消后来的回合或已经撤回的审批。
  rejectApproval(approvalId: string): void {
    if (this.approvals.get(approvalId)) this.cancel()
  }

  async answer(approvalId: string, optionId: string, commandId?: string): Promise<void> {
    const approval = this.approvals.get(approvalId)
    if (!approval || approval.answering) throw notPending()
    const check = () => {
      if (
        this.approvals.get(approvalId) !== approval ||
        this.over ||
        this.forced ||
        this.cancelling ||
        this.halted
      )
        throw notPending()
    }
    check()
    approval.answering = true
    try {
      if (this.tracking && approval.plan && this.agent.prepareApproval) {
        const snapshot = await this.agent.prepareApproval(approval.nativeId, optionId)
        check()
        for (const row of snapshot) this.showActivity(row)
      }
      if (this.tracking && (approval.plan || !approval.recorded)) {
        // 先前已在队列中的原卡、调用、范围和本次补齐的阶段快照都要写完。
        for (;;) {
          const writing = this.writes
          await writing
          check()
          if (writing === this.writes) break
        }
        if (!approval.recorded) throw notPending()
      }
      // 同步驱动接受后即结算，不在此处插入一个让取消抢先的异步间隙。
      const response = this.agent.answerApproval(approval.nativeId, optionId)
      if (response) {
        await response
        check()
      }
      const saved = this.resolveApproval(approval, { outcome: 'answered', optionId }, commandId)
      // 答复已经交给驱动。只有原卡的已答记录落盘后才允许中心收到指令成功。
      if (this.tracking && !(await saved))
        throw new EdgeError('command_result_unknown', 'the approval result could not be recorded')
    } finally {
      approval.answering = false
    }
  }

  /** 接下来由我们关掉适配器，回合按这个原因结束 */
  forceEnd(reason: 'cancelled' | 'interrupted'): void {
    this.forced ??= reason
  }

  /** 适配器没了，不会再有事件。`error` 是它自己出事时给的原因 */
  adapterGone(error: { code: ErrorCode; message: string } | undefined): void {
    // 已经要它停了，它停了：怎么停的不重要
    const reason = this.forced ?? (this.cancelling ? 'cancelled' : undefined)
    if (reason) return this.end({ reason })
    const { code, message } = error ?? { code: 'adapter_exited', message: 'the adapter is gone' }
    this.end({ reason: 'interrupted' }, { code, message })
  }

  /** 程序要退出了：正在等磁盘的话马上再试一次，还不行就把标记留给下次启动 */
  hurry(): void {
    this.lastTry = true
    this.wake()
  }

  /** 什么都不再写。正在写的那一条写完后 `settled` */
  abandon(): void {
    this.abandoned = true
    this.stopGrace()
    this.wake()
    if (this.over) return
    this.over = true
    this.finishWriting()
  }

  // ---- 事件变成记录 ----

  /** 旧页面和未启用概览的回合只报告整体进展，连原生调用编号也不传。 */
  private activity(): ActivityEvent {
    return {
      kind: 'activity',
      toolCallId: 'turn',
      toolKind: 'other',
      title: '',
      status: this.tools.size ? 'in_progress' : 'completed',
    }
  }

  private showActivity(event: Extract<DriverEvent, { type: 'activity' }>): void {
    if (event.late || event.replayed || this.halted) return
    if (this.tracking) {
      for (const change of this.tracking.observe(event)) {
        if (this.halted) return
        const record = this.record(
          change.kind === 'tool_call' || change.kind === 'tool_update'
            ? { kind: change.kind, body: change.body }
            : change,
        )
        this.queue(() => this.saveChange(change, record), record)
      }
      return
    }
    const busy = this.tools.size > 0
    const {
      callKey,
      summary: { status },
    } = event
    if (status === 'pending' || status === 'running') this.tools.add(callKey)
    else this.tools.delete(callKey)
    const stillBusy = this.tools.size > 0
    if (busy !== stillBusy) this.deps.live(this.activity())
  }

  private async saveChange(change: Change, record: NewRecord) {
    if ((await this.store(record)) && 'row' in change) this.deps.remember?.(change.row)
  }

  private writeMessage({ messageId, ...body }: Message): void {
    const record = this.record({ kind: 'agent_message', nativeId: messageId, body })
    this.queue(async () => void (await this.store(record)), record)
  }

  private requestApproval(event: Extract<DriverEvent, { type: 'approval_requested' }>): void {
    const { approvalNativeId, toolKind, title, detail, options } = event
    if (this.tracking && this.approvals.size >= MAX_QUEUED) return this.recordingFailed()
    const approval = this.approvals.add(approvalNativeId, event.plan)
    const { approvalId } = approval
    const key = this.tracking && event.callKey
    const body = limitApproval({ approvalId, toolKind, title, detail, options }, key)
    if (!body) {
      this.approvals.settle(approval)
      return this.refuseApproval()
    }
    const callKey = key && this.tracking?.associate(approvalId, key)
    const record = this.record({ kind: 'approval_requested', body, ...(callKey && { callKey }) })
    this.queue(async () => {
      approval.recorded = await this.store(record)
    }, record)
  }

  /** 审批给不了人看：和存不下来的一样，停下回合，说一声 */
  private refuseApproval(): void {
    this.log('warn', 'approval not readable')
    if (this.over || this.cancelling) return
    this.queue(() => (this.tracking ? this.markIncomplete('internal') : this.tell('internal')))
    this.cancel()
  }

  private resolveApproval(
    approval: Approval,
    outcome: Omit<ApprovalResolvedBody, 'approvalId'>,
    commandId?: string,
  ): Promise<boolean> {
    if (!this.approvals.settle(approval)) return Promise.resolve(false)
    const { approvalId } = approval
    // 同一选项可被多次提交，中心用本次答复的指令编号核实占用。
    const record = this.record(
      { kind: 'approval_resolved', body: { approvalId, ...outcome } },
      commandId,
    )
    let saved = false
    this.queue(async () => {
      if (approval.recorded) {
        saved = await this.store(record)
        if (!saved) return
      }
      await this.note(() => this.deps.runningTurns.resolveApproval(this.sessionId, approvalId))
    })
    return this.writes.then(() => saved)
  }

  private end(
    body: Omit<TurnEndBody, 'durationMs'>,
    notice?: { code: ErrorCode; message: string },
  ): void {
    if (this.over) return
    this.over = true
    this.stopGrace()
    for (const message of this.texts.finishAll()) this.writeMessage(message)
    const tracking = this.tracking
    if (tracking)
      this.queue(async () => {
        for (const change of tracking.finish()) {
          if (this.incomplete || this.abandoned) break
          const content = 'row' in change ? { kind: change.kind, body: change.body } : change
          await this.saveChange(change, this.record(content))
        }
      })
    for (const approval of this.approvals.all()) {
      void this.resolveApproval(approval, { outcome: 'expired' })
    }
    if (notice) {
      const record = this.record({ kind: 'notice', body: notice })
      this.queue(async () => void (await this.store(record)), record)
    }
    const durationMs = Math.max(0, Math.round(this.deps.clock.monotonic() - this.startedAt))
    const record = this.record({ kind: 'turn_end', body: { ...body, durationMs } })
    this.log('info', 'turn ended', { reason: body.reason, durationMs })
    this.queue(async () => {
      if ((await this.store(record)) && !this.abandoned) this.deps.ended()
    })
    this.finishWriting()
  }

  // ---- 写 ----

  private record(content: WithoutEnvelope<NewRecord>, eventId?: string): NewRecord {
    const at = new Date(this.deps.clock.now()).toISOString()
    if (this.tracking)
      return { turnId: this.turnId, at, ...content, eventId: eventId ?? randomUUID() }
    if (
      content.kind === 'tool_tracking' ||
      content.kind === 'tool_call' ||
      content.kind === 'tool_scope' ||
      content.kind === 'tool_update' ||
      content.kind === 'approval_link'
    )
      throw new Error('tracking disabled')
    return { turnId: this.turnId, at, ...content }
  }

  /** 任务自己处理错误，不能抛出 */
  private queue(task: () => Promise<void>, ordinary?: NewRecord): void {
    if (!this.tracking || !ordinary) {
      this.writes = this.writes.then(() => (this.abandoned ? undefined : task()))
      return
    }
    if (this.halted) return
    const bytes = Buffer.byteLength(JSON.stringify(ordinary))
    if (this.queued >= MAX_QUEUED || this.queuedBytes + bytes > MAX_BYTES)
      return this.recordingFailed()
    this.queued++
    this.queuedBytes += bytes
    this.writes = this.writes.then(async () => {
      if (!this.abandoned && !this.incomplete) await task()
      this.queued--
      this.queuedBytes -= bytes
    })
  }

  private finishWriting(): void {
    void this.writes.then(this.settle)
  }

  /**
   * 写一条，返回写进去了没有。磁盘出错就停在这一条上隔一会儿再试，后面的都排在它后面。
   * 写不进去要让人知道的，在它后面补一条提示
   */
  private async store(record: NewRecord): Promise<boolean> {
    if (this.tracking) return this.storeTracked(record)
    const isRequest = record.kind === 'approval_requested'
    let notice: Failure | undefined
    let failure = await this.append(record)
    while (failure) {
      let stopped = false
      // 不合协议的只跳过它自己；但审批请求没写进去就没有人能回答，不能让 agent 一直等
      if (failure !== 'internal' || isRequest) stopped = this.cancel()
      // 因为它才停下的，或者内容丢了，要说一声
      if (stopped || (failure === 'spool_full' && !this.toldFull)) notice = failure
      // 审批请求不再试：回合已经在取消，写进去也没有人回答得了
      if (failure !== 'storage_error' || isRequest || !(await this.pause())) break
      failure = await this.append(record)
    }
    if (notice) await this.tell(notice)
    return !failure
  }

  private async markIncomplete(reason: Failure) {
    if (this.incomplete || this.abandoned) return
    this.incomplete = this.halted = true
    this.cancel()
    await this.storeTracked(this.record({ kind: 'tool_tracking', body: { mode: 'incomplete' } }))
    if (!this.abandoned) await this.tell(reason)
  }

  /** 可能已经预留了序号时，连审批和结尾也只能原样重试。 */
  private async storeTracked(record: NewRecord): Promise<boolean> {
    let failure = await this.append(record)
    if (failure && failure !== 'storage_error') {
      // 容量和格式检查在预留之前。只有首次失败有这个保证。
      if (record.kind === 'turn_end') {
        const bare = bareEnding(record)
        if (bare) {
          record = bare
          failure = await this.append(record)
        }
      } else if (record.kind !== 'tool_tracking' && record.kind !== 'approval_resolved') {
        await this.markIncomplete(failure)
        return false
      }
    }
    const stopped = failure && this.cancel()
    while (failure) {
      this.stuck = true
      if (!(await this.pause())) return false
      failure = await this.append(record)
    }
    if (stopped) await this.tell('storage_error')
    return true
  }

  private async tell(notice: Failure): Promise<void> {
    this.toldFull ||= notice === 'spool_full'
    const body = { code: notice, message: FAILURES[notice] }
    await this.store(this.record({ kind: 'notice', body }))
  }

  /** 写成了返回 undefined */
  private async append(record: NewRecord): Promise<Failure | undefined> {
    if (this.abandoned) return 'storage_error'
    try {
      // 先记进标记：写完记录就崩溃的话，重启后要知道有它。审批要让它失效；消息要接着它往后补，
      // 不然被隔开的后面几段会用上它的编号，被中心当成重复的去掉
      const { runningTurns } = this.deps
      if (record.kind === 'approval_requested') {
        await runningTurns.addApproval(this.sessionId, record.body.approvalId)
      } else if (record.kind === 'agent_message' && !this.tracking) {
        await runningTurns.addNativeId(this.sessionId, record.nativeId, record.body.text)
      }
      await this.deps.records.append(this.sessionId, record, this.lastSeq)
      this.stuck = false
      return undefined
    } catch (error) {
      const code = codeOf(error)
      // 重试期间不反复记
      const again = this.stuck && code === 'storage_error'
      if (!again) this.log('warn', 'record not stored', { kind: record.kind, code })
      this.stuck = code === 'storage_error'
      if (code === 'storage_error' || code === 'spool_full') return code
      if (this.tracking) return 'internal'
      const bare = bareEnding(record)
      return bare ? this.append(bare) : 'internal'
    }
  }

  /** 从标记里去掉。去不掉只影响重启后的恢复：多补一条，中心会去掉重复的 */
  private async note(change: () => Promise<void>): Promise<void> {
    try {
      await change()
    } catch (error) {
      this.log('warn', 'mark not updated', { code: codeOf(error) })
    }
  }

  /** 等一会儿再试。返回 false 就不用再试了 */
  private async pause(): Promise<boolean> {
    if (this.lastTry) this.abandoned = true
    if (this.abandoned) return false
    await new Promise<void>((resolve) => {
      const cancel = this.deps.clock.after(RETRY_MS, resolve)
      this.wake = () => {
        cancel()
        resolve()
      }
    })
    return !this.abandoned
  }

  private log(level: 'info' | 'warn', message: string, fields: Fields = {}): void {
    this.deps.log[level](message, { sessionId: this.sessionId, turnId: this.turnId, ...fields })
  }
}
