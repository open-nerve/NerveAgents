import { randomUUID } from 'node:crypto'
import type { ToolRef, ToolScopeBody } from '@nerveagents/protocol'
import type { ToolActivity } from '../types.js'
import { evidence, type ToolScope } from './tool-tracker.js'
import { isRecord, toolIdentifier } from './wire.js'

type Page = { turns: string[]; revision?: string }
export type Directory = Page & { complete: boolean }

function valid(turns: string[]) {
  return turns.length <= 200 && turns.every(toolIdentifier) && new Set(turns).size === turns.length
}

/** 跨页必须有相同版本，不能跨版本拼接两个看来完整的半页。 */
export function combineDirectory(pages: readonly Page[], complete: boolean): Directory | undefined {
  const first = pages[0]
  if (!first || pages.length > 4) return
  const { revision } = first
  if (pages.length > 1 && !revision) return
  if (pages.some((page) => page.revision !== revision || page.turns.length > 50)) return
  const turns = pages.flatMap((page) => page.turns)
  if (!valid(turns)) return
  return { turns, complete, ...(revision && { revision }) }
}

export function historyTarget(ref: ToolRef): ref is Required<ToolRef> & { state: 'confirmed' } {
  return (
    ref.driver === 'codex' &&
    ref.format === 1 &&
    Number.isSafeInteger(ref.bindingVersion) &&
    ref.bindingVersion >= 1 &&
    ref.state === 'confirmed' &&
    toolIdentifier(ref.scopeId) &&
    toolIdentifier(ref.threadId) &&
    toolIdentifier(ref.nativeTurnId) &&
    toolIdentifier(ref.itemId) &&
    (ref.itemType === 'commandExecution' ||
      ref.itemType === 'fileChange' ||
      ref.itemType === 'mcpToolCall')
  )
}

/** Codex 按回合和单项查询。当前格式不含额外的分支依据，有其他分支标记时不猜。 */
export function checkedItem(ref: ToolRef, response: unknown): Record<string, unknown> | undefined {
  if (
    !historyTarget(ref) ||
    !isRecord(response) ||
    !Array.isArray(response.data) ||
    response.data.length !== 1
  )
    return
  const entry: unknown = response.data[0]
  if (!isRecord(entry) || entry.turnId !== ref.nativeTurnId) return
  const { item } = entry
  if (!isRecord(item) || item.id !== ref.itemId || item.type !== ref.itemType) return
  for (const part of [response, entry, item]) {
    if ('threadId' in part && part.threadId !== ref.threadId) return
    if ('turnId' in part && part.turnId !== ref.nativeTurnId) return
    if ('outputDeferred' in part && part.outputDeferred !== false) return
    if ('branchId' in part) return
  }
  return item
}

type Lower = string | null | undefined
type Input = {
  threadId: string
  executionId: string
  /** null 是已有会话缺证据。只有确定从未派活的新会话可以给 undefined。 */
  before: Lower
  legacy?: boolean
  invalidate?: (previous: ToolActivity) => void
}

type Check = 'first' | 'checkpoint' | 'approval' | 'end'

type Signature = Pick<ReturnType<typeof evidence>, 'input' | 'edits'>
type Phase = {
  scope: ToolScope
  lower: Lower
  observed?: string
  confirmed?: string
  invalid?: true
  /** 无法证明换阶段时，禁止借用上个阶段的编号。 */
  excluded?: Map<string, Signature | undefined>
  rows: Map<string, ToolActivity>
}

function candidates(dir: Directory | undefined, lower: Lower) {
  if (!dir?.complete || lower === null || !valid(dir.turns)) return
  if (lower === undefined) return dir.turns
  const index = dir.turns.indexOf(lower)
  if (index >= 0) return dir.turns.slice(0, index)
}

function updateState(ref: ToolRef, state: ToolRef['state'], nativeTurnId?: string): ToolRef {
  if (ref.state === state || ref.state === 'conflict') return ref
  return {
    ...ref,
    state,
    bindingVersion: ref.bindingVersion + 1,
    ...(nativeTurnId && { nativeTurnId }),
  }
}

/** 一次执行持有一个定位器。原生回合由目录提供，编号冲突由 tracker 提供。
 * 不允许后来的进度或重放用早期未确认的引用盖掉已核实的绑定。 */
export class ToolLocator {
  private current: Phase
  private readonly phases = new Map<string, Phase>()
  private readonly starts = new Map<string, Signature>()
  private approval: string | undefined
  private waiting = false
  private ended = false

  constructor(private readonly input: Input) {
    this.current = this.newPhase(input.before)
  }

  private newPhase(lower: Lower): Phase {
    const { threadId, executionId } = this.input
    const scope = { threadId, executionId, scopeId: randomUUID() }
    const phase = { scope, lower, rows: new Map<string, ToolActivity>() }
    this.phases.set(scope.scopeId, phase)
    return phase
  }

  get scope() {
    return this.current.scope
  }
  get awaitingPhase() {
    return this.waiting
  }
  get lower() {
    return this.waiting && this.approval ? this.approval : this.current.lower
  }

  snapshot() {
    return [...this.current.rows.values()].map((row) => ({ ...row, first: false }))
  }
  scopes(): ToolScopeBody[] {
    const out: ToolScopeBody[] = []
    for (const { confirmed, scope } of this.phases.values()) {
      if (confirmed)
        out.push({ threadId: this.input.threadId, scopeId: scope.scopeId, turnIds: [confirmed] })
    }
    return out
  }

  /** 只在第一条通知前使用。未取得新回合证据时，旧阶段封存，新通知隔离。 */
  isolate() {
    if (!this.waiting || this.ended) return
    const excluded = new Map(this.current.excluded)
    for (const { ref, summary } of this.current.rows.values()) {
      if (!ref.itemId) continue
      const finished =
        summary.status === 'succeeded' ||
        summary.status === 'failed' ||
        summary.status === 'cancelled'
      excluded.set(
        ref.itemId,
        finished && ref.state !== 'conflict' ? this.starts.get(ref.itemId) : undefined,
      )
    }
    this.starts.clear()
    this.current = this.newPhase(null)
    this.current.excluded = excluded
    this.waiting = false
    this.approval = undefined
  }

  accept(update: unknown): boolean {
    if (!isRecord(update) || !toolIdentifier(update.toolCallId)) return true
    const id = update.toolCallId
    const { excluded } = this.current
    if (update.sessionUpdate !== 'tool_call') return !excluded?.has(id)
    // 只比较与 tracker 相同的内存证据。上次有终态且本次输入不同才新开一行。
    const { input, edits } = evidence(id, update)
    if (excluded?.has(id)) {
      const previous = excluded.get(id)
      if (
        !(previous?.input && input && previous.input !== input) &&
        !(previous?.edits && edits && previous.edits !== edits)
      )
        return false
      excluded.delete(id)
    }
    this.starts.set(id, { input, edits })
    return true
  }

  owns(row: ToolActivity): boolean {
    return (
      row.executionId === this.input.executionId &&
      this.phases.get(row.ref.scopeId)?.rows.has(row.callKey) === true
    )
  }

  observe(row: ToolActivity): ToolActivity {
    const phase = this.phases.get(row.ref.scopeId)
    // 迟到的上一轮事件交还原执行，不放入这一轮。
    if (!phase || row.executionId !== this.input.executionId) return row
    const previous = phase.rows.get(row.callKey)
    const projected = this.project(phase, row, previous)
    phase.rows.set(row.callKey, projected)
    return projected
  }

  private project(phase: Phase, row: ToolActivity, previous?: ToolActivity): ToolActivity {
    let ref = previous?.ref ?? row.ref
    const incoming = row.ref
    if (previous) {
      if (
        incoming.state === 'conflict' ||
        incoming.threadId !== ref.threadId ||
        incoming.itemId !== ref.itemId ||
        (incoming.itemType && ref.itemType && ref.itemType !== incoming.itemType) ||
        (incoming.nativeTurnId && ref.nativeTurnId && ref.nativeTurnId !== incoming.nativeTurnId)
      ) {
        if (ref.state !== 'conflict') this.input.invalidate?.(previous)
        ref = updateState(ref, 'conflict')
      } else if (!ref.itemType && incoming.itemType) {
        ref = { ...ref, itemType: incoming.itemType }
      }
    } else if (
      ref.state !== 'conflict' &&
      (this.ended ||
        phase !== this.current ||
        phase.invalid ||
        phase.excluded ||
        ref.state !== 'pending' ||
        !toolIdentifier(ref.threadId) ||
        ref.threadId !== this.input.threadId ||
        !toolIdentifier(ref.itemId))
    ) {
      ref = { ...ref, state: 'unavailable' }
    }
    // 历史不可查不妨碍运行时按活动编号取证。结束后不能再把引用留在等待中。
    if (
      ref.state === 'pending' &&
      (this.input.legacy || phase.lower === null) &&
      row.summary.status !== 'pending' &&
      row.summary.status !== 'running'
    ) {
      ref = updateState(ref, 'unavailable')
    }
    const summary = this.input.legacy
      ? { ...row.summary, history: 'unsupported' as const }
      : row.summary
    return { ...row, ref, summary }
  }

  /** 只对当前阶段发出更正。发现失效先同步撤销在读的旧引用。 */
  private change(state: 'unavailable' | 'confirmed' | 'conflict', turn?: string, seal = false) {
    const changes: ToolActivity[] = []
    for (const [key, row] of this.current.rows) {
      const { ref } = row
      if (ref.state === 'unavailable' || ref.state === 'conflict') continue
      const unsupported = state === 'confirmed' && !ref.itemType
      if (unsupported && !seal) continue
      const next = unsupported ? updateState(ref, 'unavailable') : updateState(ref, state, turn)
      if (next === ref) continue
      if (next.state !== 'confirmed') this.input.invalidate?.(row)
      const changed = { ...row, first: false, ref: next }
      this.current.rows.set(key, changed)
      changes.push(changed)
    }
    return changes
  }

  private reject(conflict = false): ToolActivity[] {
    this.current.invalid = true
    delete this.current.confirmed
    this.approval = undefined
    return this.change(conflict ? 'conflict' : 'unavailable')
  }

  /** 批准只记录意图。没保存分界的阶段不能从事后剩下的目录回推。 */
  answer(approved: boolean): ToolActivity[] {
    if (this.ended || this.waiting) return []
    this.waiting = approved
    if (!approved) this.approval = undefined
    return approved && !this.approval ? this.reject() : []
  }

  private advance(available: string[] | undefined) {
    // 已保存分界时只允许一个新回合。分界缺失时，至少要见到两个新增回合
    // 才能区分两次执行，且两次都没有足够依据开放详情。
    const lower = this.approval
    if (!available || available.length !== (lower ? 1 : 2)) return
    const observed = available[0]!
    for (const phase of this.phases.values()) {
      if (phase.observed === observed || phase.lower === observed) return
    }
    this.starts.clear()
    this.current = this.newPhase(lower ?? null)
    this.current.observed = observed
    this.waiting = false
    this.approval = undefined
  }

  /** first 仅存证。checkpoint、approval 和 end 才允许据此开放历史入口。 */
  check(at: Check, dir: Directory | undefined, exclusive = true): ToolActivity[] {
    if (this.ended) return []
    if (at === 'end') {
      this.ended = true
      this.starts.clear()
    }
    const available = candidates(dir, this.lower)
    if (this.waiting) {
      if (exclusive && !this.ended) this.advance(available)
      return []
    }
    const phase = this.current
    if (phase.invalid) return []
    if (phase.lower === null || this.input.legacy || !toolIdentifier(this.input.threadId))
      return at === 'end' ? this.reject() : []
    if (!exclusive) return this.reject(true)
    if (dir?.complete && !available) return this.reject(!!phase.observed)
    if (!available?.length) {
      if (phase.observed && dir?.complete) return this.reject(true)
      if (at === 'first' || at === 'checkpoint') return []
      return this.reject()
    }
    const only = available[0]!
    if (available.length !== 1 || (phase.observed && phase.observed !== only)) {
      return this.reject(!!phase.observed)
    }
    phase.observed = only
    if (at === 'first') return []
    phase.confirmed = only
    if (at === 'approval') this.approval = only
    return this.change('confirmed', only, at === 'approval' || at === 'end')
  }
}
