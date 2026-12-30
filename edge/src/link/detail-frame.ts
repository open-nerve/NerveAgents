import type {
  ToolContentBlock,
  ToolDetail,
  ToolDetailCancel,
  ToolDetailRead,
  ToolDetailResult,
} from '@nerveagents/protocol'
import { plain, wholeEscape } from '../detail-text.js'

const MAX_BYTES = 256 * 1024
const MAX_ITEMS = 10_000
type Item = { index: number; block: ToolContentBlock; bytes: number }
type Field = { items: Item[]; bytes: number }
type Request = ToolDetailRead | ToolDetailCancel

export function identity({ requestId, sessionId, turnId, callKey, bindingVersion }: Request) {
  return { requestId, sessionId, turnId, callKey, bindingVersion }
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

// 只取一个块的一端，同时计入 JSON 转义及分隔符。不能把多字节字符拆开。
function piece(item: Item, bytes: number, tail: boolean) {
  const { block } = item
  if (block.state !== 'present' || !block.text) return
  const { text } = block
  let left = bytes - size({ ...block, text: '' }) - 1
  let i = tail ? text.length : 0
  for (;;) {
    if (tail ? i === 0 : i === text.length) break
    let next = i + (tail ? -1 : 1)
    if (
      tail ? (text.charCodeAt(next) & 0xfc00) === 0xdc00 : (text.charCodeAt(i) & 0xfc00) === 0xd800
    )
      next += tail ? -1 : 1
    const cp = text.codePointAt(Math.min(i, next))!
    left -=
      cp >= 0x10000
        ? 4
        : cp >= 0x800
          ? 3
          : cp >= 0x80 || cp === 34 || cp === 92 || cp === 10 || cp === 9
            ? 2
            : 1
    if (left < 0) break
    i = next
  }
  i = wholeEscape(text, i, tail)
  const part = tail ? text.slice(i) : text.slice(0, i)
  if (!part) return
  const clipped = { ...block, text: part }
  return { index: item.index, block: clipped, bytes: size(clipped) + 1 }
}

function ends(field: Field, budget: number, count: number) {
  const { items } = field
  const omission: ToolContentBlock = { kind: items[0]!.block.kind, state: 'omitted' }
  const half = Math.floor((budget - size(omission) - 1) / 2)
  const n = Math.floor((count - 1) / 2)
  function side(tail: boolean) {
    const kept: Item[] = []
    let bytes = half
    for (let j = 0; j < Math.min(items.length, n); j++) {
      const item = items[tail ? items.length - 1 - j : j]!
      if (bytes < item.bytes) {
        const edge = piece(item, bytes, tail)
        if (edge) kept.push(edge)
        break
      }
      kept.push(item)
      bytes -= item.bytes
    }
    return kept
  }
  const first = side(false),
    last = side(true)
  const marker = {
    index: first.at(-1)?.index ?? items[0]!.index,
    block: omission,
    bytes: size(omission) + 1,
  }
  return [...first, marker, ...last.reverse()]
}

/** 先满足小字段，再平分剩余字节。巨大输出不能挤掉命令或错误信息。
 * 已按内容分过首尾的驱动仍要按整帧、含引号和反斜杠的编码量再核对。 */
export function detailFrame(request: ToolDetailRead, detail: ToolDetail): ToolDetailResult {
  const clean: ToolDetail = {
    source: detail.source,
    capturedAt: detail.capturedAt,
    nativeCoverage: detail.nativeCoverage,
    truncated: detail.truncated,
    blocks: [],
    ...(detail.durationMs !== undefined && { durationMs: detail.durationMs }),
    ...(detail.exitCode !== undefined && { exitCode: detail.exitCode }),
  }
  const result: ToolDetailResult = {
    type: 'tool_detail_result',
    ...identity(request),
    ok: true,
    detail: clean,
  }
  const fields = new Map<ToolContentBlock['kind'], Field>()
  for (const [index, { kind, state, text }] of detail.blocks.entries()) {
    const block: ToolContentBlock = {
      kind,
      state,
      ...(state === 'present' && text !== undefined && { text: plain(text) }),
    }
    if (state === 'omitted') clean.truncated = true
    const field: Field = fields.get(kind) ?? { items: [], bytes: 0 }
    const bytes = size(block) + 1
    field.items.push({ block, bytes, index })
    field.bytes += bytes
    fields.set(kind, field)
  }
  // HTTP 外层会把内部编号换成公开代号，也给它留出空间。
  let available = MAX_BYTES - 256 - size(result)
  let count = MAX_ITEMS
  const kept: Item[] = []
  const ordered = [...fields.values()].sort((a, b) => a.bytes - b.bytes)
  for (const [i, field] of ordered.entries()) {
    const left = ordered.length - i
    const limit = Math.floor(available / left)
    const quota = Math.floor(count / left)
    const fit = field.bytes <= limit && field.items.length <= quota
    if (!fit) clean.truncated = true
    for (const item of fit ? field.items : ends(field, limit, quota)) {
      kept.push(item)
      available -= item.bytes
      count--
    }
  }
  clean.blocks = kept.sort((a, b) => a.index - b.index).map((i) => i.block)
  return result
}
