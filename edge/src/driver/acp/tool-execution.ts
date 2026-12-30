import type { ToolActivity } from '../types.js'
import { ReadError, InvalidDirectory } from './history-reader.js'
import { ToolLocator, type Directory } from './tool-locator.js'
import type { ToolAccess } from './tool-access.js'
import { systemEvent } from './tool-summary.js'
import { isRecord } from './wire.js'

type Context = {
  access: ToolAccess
  threadId: string
  cwd: string
  executionId: string
  signal: AbortSignal
  publish(row: ToolActivity): void
}
const bounded = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(2000)])
async function directory(
  c: Context,
  signal: AbortSignal,
  lower?: string,
): Promise<Directory | undefined> {
  try {
    const thread = await c.access.reader.open(c.threadId, c.cwd, signal)
    try {
      return await thread.directory(lower)
    } finally {
      await thread.close()
    }
  } catch (error) {
    if (error instanceof InvalidDirectory) return { turns: [], complete: false }
    return
  }
}

export class ToolExecution {
  readonly locator: ToolLocator
  private readonly running = new Map<string, ToolActivity>()
  private started = false
  private checking: Promise<void> | undefined
  private ending = false
  private dirty = false
  private checkingAbort: AbortController | undefined

  private constructor(
    private readonly ctx: Context,
    readonly before: string | null | undefined,
    legacy: boolean,
  ) {
    this.locator = new ToolLocator({
      ...ctx,
      before,
      legacy,
      invalidate: (row) => ctx.access.invalidate(row.callKey),
    })
  }
  static async prepare(c: Context, fresh: boolean) {
    let before: string | null | undefined
    let legacy = false
    if (!fresh) {
      try {
        const thread = await c.access.reader.open(c.threadId, c.cwd, bounded(c.signal))
        try {
          before = (await thread.latest()) ?? null
        } finally {
          await thread.close()
        }
      } catch (error) {
        legacy = error instanceof ReadError && error.reason === 'unsupported'
        before = null
      }
    }
    c.signal.throwIfAborted()
    return new ToolExecution(c, before, legacy)
  }
  private async check(
    at: 'first' | 'approval' | 'checkpoint' | 'end',
    signal = bounded(this.ctx.signal),
  ) {
    const lower = this.locator.lower
    const dir = lower === null ? undefined : await directory(this.ctx, signal, lower)
    if (this.ending && at !== 'end') return []
    return this.locator
      .check(at, dir, !this.ctx.signal.aborted && dir?.complete !== false)
      .map((row) => this.decorate(row))
  }
  private decorate(row: ToolActivity, note?: Record<string, unknown>) {
    const { ref, summary } = row
    const id = ref.itemId
    if (id && ref.scopeId === this.locator.scope.scopeId) {
      if (
        (summary.status === 'running' || summary.status === 'pending') &&
        ref.state !== 'conflict'
      )
        this.running.set(id, row)
      else this.running.delete(id)
    }
    const tagged = this.ctx.access.observe(row, this.ctx.cwd, note)
    if (ref.state !== 'confirmed' || !ref.nativeTurnId || !ref.threadId) return tagged
    return {
      ...tagged,
      scope: { scopeId: ref.scopeId, threadId: ref.threadId, turnIds: [ref.nativeTurnId] },
    }
  }
  observe(row: ToolActivity, note?: Record<string, unknown>) {
    if (row.replayed || row.executionId !== this.ctx.executionId) return row
    // ACP 已经应答，但本次执行还在核对目录，turn_end 尚未送出。
    // 让同一次调用的退出和目录共用一条版本链，避免确认覆盖了先到的撤销。
    if (row.late) {
      if (!this.locator.owns(row)) return row
      row = { ...row }
      delete row.late
    }
    const projected = this.decorate(this.locator.observe(row), note)
    // 目录查询按阶段合并。首报只记证据，复核后才能在本轮结束前查看。
    const first = !this.started
    this.started = true
    const finished = !['pending', 'running'].includes(row.summary.status)
    if (!this.ending && (first || (finished && projected.ref.state === 'pending'))) {
      this.dirty = true
      if (!this.checking) {
        const abort = (this.checkingAbort = new AbortController())
        this.checking = this.refresh(
          first,
          AbortSignal.any([bounded(this.ctx.signal), abort.signal]),
        )
      }
    }
    return projected
  }
  private async refresh(first: boolean, signal: AbortSignal) {
    try {
      if (first) for (const row of await this.check('first', signal)) this.ctx.publish(row)
      while (this.dirty && !this.ending && !signal.aborted) {
        this.dirty = false
        for (const row of await this.check('checkpoint', signal)) this.ctx.publish(row)
      }
    } finally {
      this.checking = undefined
      this.checkingAbort = undefined
    }
  }
  private async boundary(at: 'approval' | 'end') {
    const signal = bounded(this.ctx.signal)
    const abort = () => this.checkingAbort?.abort()
    signal.addEventListener('abort', abort, { once: true })
    try {
      await this.checking
      if (at === 'end') this.ending = true
      return await this.check(at, signal)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
  progress(note: Record<string, unknown>) {
    if (typeof note.toolCallId !== 'string') return
    const row = this.running.get(note.toolCallId)
    if (row) this.ctx.access.observe(row, this.ctx.cwd, note)
  }
  async approval() {
    await this.boundary('approval')
    // 先前推到消费队列的确认也可能正在等这次审批放锁。交给调用者一份完整快照，按键和版本去重。
    return this.locator.snapshot().map((row) => this.decorate(row))
  }
  answer(approved: boolean) {
    for (const row of this.locator.answer(approved)) this.ctx.publish(this.decorate(row))
  }
  isPhaseStart(note: unknown) {
    return (
      this.locator.awaitingPhase &&
      isRecord(note) &&
      typeof note.toolCallId === 'string' &&
      !systemEvent(note.toolCallId, note)
    )
  }
  async transition() {
    await this.checking
    await this.check('first')
    if (this.locator.awaitingPhase) this.locator.isolate()
    for (const row of this.running.values()) this.ctx.access.finish(row.callKey)
    this.running.clear()
    this.started = false
  }
  async end() {
    return this.started ? this.boundary('end') : []
  }
  close() {
    this.ending = true
    this.checkingAbort?.abort()
    for (const row of this.running.values()) this.ctx.access.finish(row.callKey)
    this.running.clear()
  }
}
