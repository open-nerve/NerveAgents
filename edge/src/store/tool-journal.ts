// 一个会话同时只有一个事务。小文件记住正在追加的原件或正在处理的回执，
// 进度文件只追加可恢复的概览、关联及文字摘要，下一回合启用时换新。
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  DurableRecord,
  RecordRejection,
  RecordsAck,
  ToolDetailRead,
} from '@nerveagents/protocol'
import { isDurableRecord, parseCenterToEdge } from '@nerveagents/protocol/validate'
import { toolEvidence, type ToolRecord } from './tool-evidence.js'
import { EdgeError } from '../errors.js'
import { appendAt, parseJson, removeFile, syncDir, writeWhole } from './files.js'

export const MAX_RECORD_BYTES = 2 * 1024 * 1024
const PROGRESS_BYTES = 16 * 1024 * 1024
const MAX_EVENTS = 32_768
const MAX_RECEIPT_BYTES = 128 * 1024
export const RESERVE_BYTES = 512 * 1024

export const full = () => new EdgeError('spool_full', 'the spool of this session is full')
export const uncertain = () =>
  new EdgeError('storage_error', 'cannot verify the stored records of this session')
export class InvalidReceipt extends EdgeError {
  constructor() {
    super('storage_error', 'cannot accept this rejection for the sent batch')
  }
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const fingerprint = (record: DurableRecord) => hash(JSON.stringify(record))
// 进度换到下一回合时，旧回合可能仍在队列。保留头尾摘要，不能只核实最新几行。
function advance(chain: string, records: DurableRecord[]) {
  for (const record of records) if (record.eventId) chain = hash(chain + fingerprint(record))
  return chain
}
const validNumber = (n: number) => Number.isSafeInteger(n) && n >= 0
const text = (data: Buffer) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
function verify(valid: unknown): asserts valid {
  if (!valid) throw uncertain()
}

export type RejectApproval = (sessionId: string, turnId: string, approvalId: string) => void
export type Progress = {
  turnId: string
  seq: number
  eventId: string
  at: string
  digest: string
} & (
  | Extract<
      DurableRecord,
      { kind: 'tool_tracking' | 'tool_call' | 'tool_update' | 'tool_scope' | 'approval_link' }
    >
  | { kind: 'agent_message'; nativeId: string; hash: string; length: number; truncated?: boolean }
  | { kind: 'approval_requested'; approvalId: string; callKey?: string; plan?: true }
  | {
      kind: 'approval_resolved'
      approvalId: string
      outcome: 'answered' | 'expired'
      implemented?: true
    }
  | { kind: 'notice' | 'turn_end' }
)
type Receipt = { ack: RecordsAck; batch: number[]; digest: string }
type Work = { adding: DurableRecord } | { receiving: Receipt }
type State = {
  version: 1
  sessionId: string
  ackedSeq: number
  confirmedEnd?: string
  verifyThrough?: number
  left: string
  right: string
  // 最后明确处置过的一批拒收。不随下一批成功的确认丢失。
  rejected?: RecordRejection[]
  log?: { size: number; chain: string; through: number }
  work?: Work
}

function project(record: DurableRecord): Progress {
  const { eventId, seq, turnId, at, kind } = record
  verify(eventId)
  const base = { eventId, seq, turnId, at, digest: fingerprint(record) }
  switch (kind) {
    case 'agent_message': {
      const { text } = record.body
      return {
        ...base,
        kind,
        nativeId: record.nativeId,
        length: text.length,
        hash: hash(text),
        truncated: record.body.truncated === true,
      }
    }
    case 'approval_requested':
      return {
        ...base,
        kind,
        approvalId: record.body.approvalId,
        ...(record.callKey && { callKey: record.callKey }),
        ...(record.body.toolKind === 'switch_mode' &&
          record.body.options.some((o) => o.optionId === 'implement_plan') && {
            plan: true as const,
          }),
      }
    case 'approval_resolved':
      return {
        ...base,
        kind,
        approvalId: record.body.approvalId,
        outcome: record.body.outcome,
        ...(record.body.optionId === 'implement_plan' && { implemented: true as const }),
      }
    case 'notice':
    case 'turn_end':
      return { ...base, kind }
    default:
      return { ...record, ...base }
  }
}

// 预留分层。带任意长选项的已答审批、普通提示和启用事件都不能吃掉收尾空间。
export function reserveBytes(record: DurableRecord) {
  if (record.kind === 'turn_end') return 0
  if (record.kind === 'tool_tracking' && record.body.mode === 'incomplete') return 8 * 1024
  if (
    record.kind === 'approval_resolved' &&
    (record.body.outcome === 'expired' || Buffer.byteLength(JSON.stringify(record)) <= 1536)
  )
    return 16 * 1024
  return RESERVE_BYTES
}

function actions(
  sessionId: string,
  ack: RecordsAck,
  batch: readonly number[],
  records: DurableRecord[],
) {
  verify(
    parseCenterToEdge(JSON.stringify(ack)).type === 'records_ack' && ack.sessionId === sessionId,
  )
  verify(
    batch.length > 0 &&
      batch.length <= 500 &&
      batch.at(-1) === ack.ackedSeq &&
      batch.length === records.length &&
      batch.every((n, i) => n === records[i]?.seq),
  )
  const approvals: { turnId: string; approvalId: string }[] = []
  const bySeq = new Map(records.map((record) => [record.seq, record]))
  for (const { seq, reason } of ack.rejected ?? []) {
    const record = bySeq.get(seq)
    if (
      !record ||
      record.kind === 'turn_end' ||
      record.kind === 'tool_tracking' ||
      record.kind === 'tool_scope'
    )
      throw new InvalidReceipt()
    if (record.kind === 'approval_requested')
      approvals.push({ turnId: record.turnId, approvalId: record.body.approvalId })
    else if (reason === 'approval_unavailable') throw new InvalidReceipt()
  }
  return approvals
}

function confirmation(state: State, ack: RecordsAck, records: DurableRecord[]) {
  const last = records.findLast((r) => r.kind === 'turn_end')
  return {
    left: advance(state.left, records),
    ackedSeq: ack.ackedSeq,
    ...(last && { confirmedEnd: last.turnId }),
  }
}
function encode(state: State) {
  const body = JSON.stringify(state)
  return JSON.stringify({ state, checksum: hash(body) })
}
function begins(record: DurableRecord) {
  return record.kind === 'tool_tracking' && record.body.mode === 'enabled'
}
export class ToolJournal {
  private readonly file: string
  private readonly log: string
  private state: State
  // 轮换恢复进度后，队列里尚未确认的旧事件也要能识别重放。
  private readonly queued = new Map<string, Pick<Progress, 'seq' | 'digest'>>()
  private readonly entries = new Map<string, Progress>()
  // 改名后的目录同步可能失败。再次操作前必须先完成原写入。
  private saving: State | undefined
  private onReject: RejectApproval | undefined
  private readonly dir: string
  private readonly sessionId: string
  constructor(dir: string, sessionId: string) {
    this.dir = dir
    this.sessionId = sessionId
    this.file = join(dir, sessionId + '.txn')
    this.log = join(dir, sessionId + '.progress')
    this.state = { version: 1, sessionId, ackedSeq: 0, left: '', right: '' }
  }
  get confirmed() {
    return this.state.ackedSeq
  }
  get blocked() {
    return this.confirmed < (this.state.verifyThrough ?? 0)
  }
  get confirmedEnd() {
    return this.state.confirmedEnd
  }
  get rejected() {
    const { work, rejected } = this.state
    return structuredClone(
      (work && 'receiving' in work && work.receiving.ack.rejected) || rejected || [],
    )
  }
  get reserved() {
    const work = this.saving?.work ?? this.state.work
    return work && 'adding' in work ? work.adding : undefined
  }
  get unfinished() {
    return !!(this.saving || this.state.work)
  }
  /** 只返回需要复核的一行。不能在每次点击时复制整轮进度。 */
  evidence(q: ToolDetailRead, queue: readonly { tool?: ToolRecord; end?: string }[]) {
    return toolEvidence(q, this.entries.values(), queue, new Set(this.rejected.map((r) => r.seq)))
  }
  progress(turnId: string) {
    return structuredClone([...this.entries.values()].filter((p) => p.turnId === turnId))
  }
  async open() {
    verify((await stat(this.file)).size <= MAX_RECORD_BYTES + MAX_RECEIPT_BYTES)
    const data = text(await readFile(this.file))
    const parsed = parseJson(data) as { state?: State } | undefined
    const saved = parsed?.state
    verify(
      saved &&
        saved.version === 1 &&
        saved.sessionId === this.sessionId &&
        validNumber(saved.ackedSeq) &&
        encode(saved) === data,
    )
    this.state = saved
    const { log, work } = saved
    if (work && 'adding' in work) {
      verify(
        isDurableRecord(work.adding) && work.adding.eventId && work.adding.seq > saved.ackedSeq,
      )
      // 新回合覆盖旧进度时中止，重做的第一行取自已核实的待追加原件。
      if (begins(work.adding)) return
    }
    if (!log) return
    verify(
      validNumber(log.size) &&
        log.size <= PROGRESS_BYTES &&
        (await stat(this.log)).size <= PROGRESS_BYTES,
    )
    const bytes = await readFile(this.log)
    verify(bytes.length >= log.size && bytes[log.size - 1] === 10)
    if (bytes.length !== log.size) verify(work && 'adding' in work)
    let chain = '',
      through = 0
    for (const line of text(bytes.subarray(0, log.size)).slice(0, -1).split('\n')) {
      const event = parseJson(line) as Progress | undefined
      verify(event && event.eventId && !this.entries.has(event.eventId) && event.seq > through)
      through = event.seq
      chain = hash(chain + line + '\n')
      this.entries.set(event.eventId, event)
    }
    verify(chain === log.chain && through === log.through)
  }
  validate(records: DurableRecord[]) {
    const { log, ackedSeq, left, right } = this.state
    const draft = this.reserved?.seq
    verify(
      advance(
        left,
        records.filter((r) => r.seq > ackedSeq && r.seq !== draft),
      ) === right,
    )
    if (log && log.through > ackedSeq) verify(records.some((r) => r.seq === log.through))
    const active = new Map([...this.entries.values()].map((p) => [p.seq, p]))
    const present = new Set(records.map((r) => r.seq))
    for (const seq of active.keys()) if (seq > ackedSeq) verify(present.has(seq))
    for (const r of records) {
      const p = active.get(r.seq)
      if (r.eventId && r.seq > ackedSeq && r.seq !== draft) {
        verify(!this.queued.has(r.eventId))
        this.queued.set(r.eventId, { seq: r.seq, digest: fingerprint(r) })
      }
      if (p) verify(p.eventId === r.eventId && p.digest === fingerprint(r))
    }
  }
  private async save(state: State) {
    this.saving = state
    const data = encode(state)
    verify(Buffer.byteLength(data) <= MAX_RECORD_BYTES + MAX_RECEIPT_BYTES)
    await writeWhole(this.file, data)
    const previous = this.state
    // 只有最终提交同步后才让读取者看到新进度。同步失败的重试也走这里。
    if (previous.work && 'adding' in previous.work && !state.work) {
      const record = previous.work.adding
      const entry = project(record)
      if (begins(record)) this.entries.clear()
      this.entries.set(entry.eventId, entry)
      this.queued.set(entry.eventId, { seq: entry.seq, digest: entry.digest })
    }
    if (state.ackedSeq > previous.ackedSeq) {
      for (const [key, { seq }] of this.queued) {
        if (seq > state.ackedSeq) break
        this.queued.delete(key)
      }
    }
    this.state = state
    this.saving = undefined
  }
  // 只能由本会话的串行队列调用。落盘的最后一步未确认时，按原件重做。
  async resume(
    append: (record: DurableRecord) => Promise<void>,
    first: (n: number) => DurableRecord[],
  ) {
    if (this.saving) await this.save(this.saving)
    const { work, ...rest } = this.state
    if (!work) return
    if ('receiving' in work) {
      const { ack, batch, digest } = work.receiving
      const records = first(batch.length)
      verify(hash(JSON.stringify(records)) === digest)
      const requests = actions(this.sessionId, ack, batch, records)
      // 重启后旧执行进程已不存在。运行时只有仍持有原卡的实例能接受同步取消。
      for (const { turnId, approvalId } of requests)
        this.onReject?.(this.sessionId, turnId, approvalId)
      await this.save({
        ...rest,
        ...confirmation(rest, ack, records),
        ...(ack.rejected && { rejected: ack.rejected }),
      })
      this.onReject = undefined
      return
    }
    const record = work.adding
    const entry = project(record)
    const line = JSON.stringify(entry) + '\n'
    const previous = begins(record) ? undefined : rest.log
    await append(record)
    if (previous) {
      verify(await appendAt(this.log, line, previous.size))
      await syncDir(this.dir)
    } else await writeWhole(this.log, line)
    const log = {
      size: (previous?.size ?? 0) + Buffer.byteLength(line),
      chain: hash((previous?.chain ?? '') + line),
      through: record.seq,
    }
    await this.save({ ...rest, log, right: advance(rest.right, [record]) })
  }
  duplicate(record: DurableRecord) {
    const known =
      record.eventId && (this.entries.get(record.eventId) ?? this.queued.get(record.eventId))
    if (!known) return
    verify(known.digest === fingerprint({ ...record, seq: known.seq }))
    return known.seq
  }
  async reserve(record: DurableRecord) {
    verify(
      !this.unfinished &&
        record.seq > this.confirmed &&
        record.seq > (this.state.log?.through ?? 0),
    )
    if (begins(record) && this.entries.size) {
      const current = this.entries.values().next().value!.turnId
      verify(
        current !== record.turnId &&
          [...this.entries.values()].some((e) => e.turnId === current && e.kind === 'turn_end'),
      )
    }
    const extra = Buffer.byteLength(JSON.stringify(project(record))) + 1
    // 进度只保存答复状态和编号，与选项长度无关。回合结束前不能压缩，
    // 为最多 256 张已送达的卡预留结算空间。队列中的超长选项则等确认腾出容量。
    const reserve = record.kind === 'approval_resolved' ? 16 * 1024 : reserveBytes(record)
    if (
      !begins(record) &&
      ((this.state.log?.size ?? 0) + extra > PROGRESS_BYTES - reserve ||
        this.entries.size >= MAX_EVENTS - Math.ceil(reserve / 512))
    )
      throw full()
    await this.save({ ...this.state, work: { adding: record } })
  }
  async requireVerification(seq: number) {
    verify(!this.unfinished && validNumber(seq))
    if (seq <= Math.max(this.confirmed, this.state.verifyThrough ?? 0)) return
    await this.save({ ...this.state, verifyThrough: seq })
  }
  async receive(
    ack: RecordsAck,
    batch: number[],
    records: DurableRecord[],
    reject: RejectApproval | undefined,
  ) {
    verify(!this.unfinished && ack.ackedSeq > this.confirmed)
    try {
      actions(this.sessionId, ack, batch, records)
    } catch (error) {
      // 有效批次收到了不可能的拒收。保留原件，只有重连后重新核实整批才可接活。
      if (error instanceof InvalidReceipt) await this.requireVerification(ack.ackedSeq)
      throw error
    }
    if (!ack.rejected) {
      await this.save({ ...this.state, ...confirmation(this.state, ack, records) })
      return
    }
    this.onReject = reject
    const receiving = { ack, batch, digest: hash(JSON.stringify(records)) }
    await this.save({ ...this.state, work: { receiving } })
  }
  async remove() {
    await removeFile(this.file)
    await removeFile(this.log)
  }
}
