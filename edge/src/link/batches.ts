// 把记录分成一条条消息。中心不收更大的，也不收列表项更多的
import type { DurableRecord } from '@nerveagents/protocol'

const MAX_BYTES = 4 * 1024 * 1024
export const MAX_RECORDS = 500
const MAX_ITEMS = 10_000
/** 消息里除了记录还有这些。会话编号最长 64 个字符 */
const ENVELOPE_BYTES = Buffer.byteLength(
  JSON.stringify({ type: 'records', sessionId: 'x'.repeat(64), records: [] }),
)

/** 和中心一样数：不管嵌套在哪一层，每个列表的每一项都算 */
function countItems(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0
  const own = Array.isArray(value) ? value.length : 0
  return Object.values(value).reduce<number>((sum, item) => sum + countItems(item), own)
}

/** 次序不变，每批尽量多放。一条就超过上限的单独成一批，正常的记录到不了 */
export function toBatches(records: DurableRecord[]): DurableRecord[][] {
  const batches: DurableRecord[][] = []
  let bytes = 0
  let items = 0
  for (const record of records) {
    // 加上逗号，加上它自己这一项
    const size = Buffer.byteLength(JSON.stringify(record)) + 1
    const count = countItems(record) + 1
    bytes += size
    items += count
    const batch = batches.at(-1)
    if (batch && batch.length < MAX_RECORDS && bytes <= MAX_BYTES && items <= MAX_ITEMS) {
      batch.push(record)
    } else {
      batches.push([record])
      bytes = ENVELOPE_BYTES + size
      items = count
    }
  }
  return batches
}
