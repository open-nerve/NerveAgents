import { isDeepStrictEqual } from 'node:util'
import type {
  ApprovalLinkBody,
  ToolCallBody,
  ToolScopeBody,
  ToolSummary,
} from '@nerveagents/protocol'
import type { ToolActivity } from '../driver/types.js'

export type Change =
  | { kind: 'tool_scope'; body: ToolScopeBody }
  | { kind: 'approval_link'; body: ApprovalLinkBody }
  | { kind: 'tool_call' | 'tool_update'; body: ToolCallBody; row: ToolActivity }

const active = (status: ToolSummary['status']) => status === 'pending' || status === 'running'

/** 计划阶段完整快照和先前在途的通知可以交错。只接纳同一次调用上真正的变化。 */
function newer(before: ToolActivity, row: ToolActivity): ToolActivity {
  if (row.ref.bindingVersion < before.ref.bindingVersion) return before
  const prior = before.summary.status
  const next = row.summary.status
  const keep =
    prior === next ||
    (prior === 'running' && next === 'pending') ||
    (!active(prior) && (prior !== 'unknown' || active(next)))
  const summary = keep ? { ...row.summary, status: prior } : row.summary
  return isDeepStrictEqual(before.summary, summary) && isDeepStrictEqual(before.ref, row.ref)
    ? before
    : { ...row, first: false, summary }
}

/** 一回合一份，只保存可入队的行。按接收次序判重，写盘与重试由 Turn 串行处理。 */
export class ToolRecords {
  private readonly rows = new Map<string, ToolActivity>()
  private readonly scopes = new Set<string>()
  private readonly awaiting = new Map<string, string[]>()

  constructor(private readonly executionId: string) {}

  /** 审批可以先于调用，也可以先答完。只预留关系，不能单凭这张卡创建调用。 */
  associate(approvalId: string, key: string): string | undefined {
    if (this.rows.has(key)) return key
    const ids = this.awaiting.get(key) ?? []
    ids.push(approvalId)
    this.awaiting.set(key, ids)
  }

  *observe(event: ToolActivity): Generator<Change> {
    if (event.late || event.replayed || event.executionId !== this.executionId) return
    const { callKey } = event
    const previous = this.rows.get(callKey)
    if (!previous && !event.first) return
    const change = previous ? newer(previous, event) : event
    if (change === previous) return
    const row = structuredClone(change)
    const { scope, ref, summary } = row
    if (scope && ref.state === 'confirmed' && !this.scopes.has(scope.scopeId)) {
      this.scopes.add(scope.scopeId)
      yield { kind: 'tool_scope', body: scope }
    }
    this.rows.set(callKey, row)
    yield { kind: previous ? 'tool_update' : 'tool_call', body: { callKey, summary, ref }, row }
    for (const approvalId of this.awaiting.get(callKey) ?? []) {
      yield { kind: 'approval_link', body: { approvalId, callKey } }
    }
    this.awaiting.delete(callKey)
  }

  /** 正常结束前驱动已经限时核实过。强关或适配器退出也不能留下还在执行或定位的行。 */
  *finish(): Generator<Change> {
    for (const row of this.rows.values()) {
      const { summary, ref } = row
      const unresolved = ref.state === 'pending'
      const running = active(summary.status)
      if (!unresolved && !running) continue
      yield* this.observe({
        ...row,
        first: false,
        summary: running ? { ...summary, status: 'unknown' } : summary,
        ref: unresolved
          ? { ...ref, state: 'unavailable', bindingVersion: ref.bindingVersion + 1 }
          : ref,
      })
    }
  }
}
