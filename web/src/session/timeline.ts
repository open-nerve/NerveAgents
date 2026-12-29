import type { ApprovalState, TimelineRecord } from '@nerveagents/protocol'

// 中心只会改动审批状态，而且只能由待回答变为已回答或过期。
// 对外只交出新数组，正在显示的快照不会因下一批数据而改变。
export class Timeline {
  private readonly index = new Map<number, TimelineRecord>()
  private readonly early = new Map<number, ApprovalState>()
  records: TimelineRecord[] = []

  answer(id: number, state: ApprovalState) {
    if (state.status === 'pending') return
    const row = this.index.get(id)
    if (!row) {
      this.early.set(id, state)
    } else if (row.kind === 'approval' && row.body.state.status === 'pending') {
      this.add([{ ...row, body: { ...row.body, state } }])
    }
  }

  add(rows: TimelineRecord[]) {
    const tail = this.records.at(-1)?.id ?? 0
    const appended: TimelineRecord[] = []
    let reorder = false
    for (let row of rows) {
      const old = this.index.get(row.id)
      if (old) {
        if (old.kind !== 'approval' || old.body.state.status !== 'pending') continue
        if (row.kind !== 'approval' || row.body.state.status === 'pending') continue
      } else if (row.kind === 'approval') {
        const state = this.early.get(row.id)
        if (state) {
          this.early.delete(row.id)
          row = { ...row, body: { ...row.body, state } }
        }
      }
      this.index.set(row.id, row)
      if (row.id <= (appended.at(-1)?.id ?? tail)) reorder = true
      appended.push(row)
    }
    if (reorder) this.records = [...this.index.values()].sort((a, b) => a.id - b.id)
    else if (appended.length) this.records = this.records.concat(appended)
  }

  // 编号在所有会话之间共享。推送可能乱序，不能把最大的编号当成已读到的位置。
  // 从 HTTP 确认读完的地方开始，连续收到的部分才可以跳过。
  after(confirmed: number) {
    while (this.index.has(confirmed + 1)) confirmed++
    const first = this.records.find(
      (r) => r.kind === 'approval' && r.body.state.status === 'pending',
    )
    return first ? Math.min(confirmed, first.id - 1) : confirmed
  }
}
