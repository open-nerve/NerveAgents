// 把一条放不下的分成几条消息。中心不收更大的，也不收列表项更多的
import type { CommandsState, DurableRecord, SeenCommand } from '@nerveagents/protocol'

const MAX_BYTES = 4 * 1024 * 1024
export const MAX_RECORDS = 500
const MAX_ITEMS = 10_000
/** 消息里除了要放的还有这些。会话编号最长 64 个字符。`commands_state` 的比它短 */
const ENVELOPE_BYTES = Buffer.byteLength(
  JSON.stringify({ type: 'records', sessionId: 'x'.repeat(64), records: [] }),
)

/** 和中心一样数：不管嵌套在哪一层，每个列表的每一项都算 */
function countItems(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0
  const own = Array.isArray(value) ? value.length : 0
  return Object.values(value).reduce<number>((sum, item) => sum + countItems(item), own)
}

/** 次序不变，每批尽量多放。一件就超过上限的单独成一批，正常的到不了 */
function pack<T>(parts: T[], most: number): T[][] {
  const batches: T[][] = []
  let bytes = 0
  let items = 0
  for (const part of parts) {
    // 加上逗号，加上它自己这一项
    const size = Buffer.byteLength(JSON.stringify(part)) + 1
    const count = countItems(part) + 1
    bytes += size
    items += count
    const batch = batches.at(-1)
    if (batch && batch.length < most && bytes <= MAX_BYTES && items <= MAX_ITEMS) {
      batch.push(part)
    } else {
      batches.push([part])
      bytes = ENVELOPE_BYTES + size
      items = count
    }
  }
  return batches
}

export const toBatches = (records: DurableRecord[]): DurableRecord[][] => pack(records, MAX_RECORDS)

/** 对账的答复，至少一条。正在做的都在第一条，没见过的都在最后一条，中心靠这个次序理解别的结果 */
export function toStates(
  seen: SeenCommand[],
  running: string[],
  unseen: string[],
): CommandsState[] {
  const parts: Partial<CommandsState>[] = [
    { running },
    ...seen.map((one) => ({ seen: [one] })),
    { unseen },
  ]
  return pack(parts, Infinity).map((batch) => ({
    type: 'commands_state',
    seen: batch.flatMap((part) => part.seen ?? []),
    running: batch.flatMap((part) => part.running ?? []),
    unseen: batch.flatMap((part) => part.unseen ?? []),
  }))
}
