// 等着人回答的审批
import { randomUUID } from 'node:crypto'

export interface Approval {
  /** 给外面用的编号，适配器重启后也不会重复 */
  readonly approvalId: string
  /** 驱动给的编号，回答时用 */
  readonly nativeId: string
  /** 请求已经写进记录。没写进去的，也不能写它的结果 */
  recorded: boolean
  readonly plan: boolean
  answering: boolean
}

export class PendingApprovals {
  private readonly pending = new Map<string, Approval>()

  get size(): number {
    return this.pending.size
  }

  add(nativeId: string, plan = false): Approval {
    const approval = { approvalId: randomUUID(), nativeId, recorded: false, plan, answering: false }
    this.pending.set(approval.approvalId, approval)
    return approval
  }

  get(approvalId: string): Approval | undefined {
    return this.pending.get(approvalId)
  }

  findNative(nativeId: string): Approval | undefined {
    return [...this.pending.values()].find((approval) => approval.nativeId === nativeId)
  }

  all(): Approval[] {
    return [...this.pending.values()]
  }

  /** 有结果了。已经有过结果的返回 false，所以一个审批只会写一次结果 */
  settle(approval: Approval): boolean {
    return this.pending.delete(approval.approvalId)
  }
}
