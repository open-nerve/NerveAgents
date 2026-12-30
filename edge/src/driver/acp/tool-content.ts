import type { ToolContentBlock, ToolDetail, ToolItemType } from '@nerveagents/protocol'
import type { ToolActivity } from '../types.js'
import { isRecord, toolIdentifier } from './wire.js'

type Value = Record<string, unknown>
type Kind = ToolContentBlock['kind']
type Fragment = { kind: Kind; head: Buffer; tail?: Buffer }

const RUNTIME_BYTES = 64 * 1024
const MACHINE_BYTES = 8 * 1024 * 1024
const HISTORY_FIELD_BYTES = 256 * 1024
const BLOCKS = 10_000

const record = (value: unknown): Value => (isRecord(value) ? value : {})
const string = (value: unknown) => (typeof value === 'string' ? value : undefined)

function plain(text: string) {
  return text.replace(/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, (c) =>
    c === '\t' || c === '\n' ? c : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}

function start(bytes: Buffer, n: number) {
  let end = Math.min(bytes.length, n)
  while ((bytes[end]! & 0xc0) === 0x80) end--
  return Buffer.from(bytes.subarray(0, end))
}
function end(bytes: Buffer, n: number) {
  let offset = Math.max(0, bytes.length - n)
  while ((bytes[offset]! & 0xc0) === 0x80) offset++
  return Buffer.from(bytes.subarray(offset))
}
const byteSize = (fragment?: Fragment) =>
  fragment ? fragment.head.length + (fragment.tail?.length ?? 0) : 0

/** 首尾各保留一半。裁剪后复制字节，不能让小切片继续引用整条原消息。 */
function append(kind: Kind, value: string, limit: number, previous?: Fragment): Fragment {
  const half = Math.floor(limit / 2)
  if (value.length > limit * 2) {
    return {
      kind,
      head: previous?.tail
        ? start(previous.head, half)
        : start(
            Buffer.concat([
              previous?.head ?? Buffer.alloc(0),
              Buffer.from(plain(value.slice(0, half))),
            ]),
            half,
          ),
      tail: end(Buffer.from(plain(value.slice(-half))), half),
    }
  }
  const delta = Buffer.from(plain(value))
  if (previous?.tail) {
    return {
      kind,
      head: start(previous.head, half),
      tail: end(Buffer.concat([previous.tail, delta]), half),
    }
  }
  const bytes = previous ? Buffer.concat([previous.head, delta]) : delta
  if (bytes.length <= limit) return { kind, head: bytes }
  return { kind, head: start(bytes, half), tail: end(bytes, half) }
}

function parts({ kind, head, tail }: Fragment): ToolContentBlock[] {
  if (!head.length && !tail) return [{ kind, state: 'empty' }]
  const blocks: ToolContentBlock[] = []
  if (head.length) blocks.push({ kind, state: 'present', text: head.toString() })
  if (tail) {
    blocks.push({ kind, state: 'omitted' })
    if (tail.length) blocks.push({ kind, state: 'present', text: tail.toString() })
  }
  return blocks
}

function json(value: unknown): string | undefined {
  try {
    return JSON.stringify(value, (key, field: unknown) => (key === '_meta' ? undefined : field))
  } catch {
    // 异常深的参数也不能让一次查询终止执行会话。
    return
  }
}
function argumentsOf(input: Value) {
  if (
    typeof input.server !== 'string' ||
    typeof input.tool !== 'string' ||
    !Object.hasOwn(input, 'arguments')
  )
    return
  return json({ server: input.server, tool: input.tool, arguments: input.arguments })
}
function pathOf(path: unknown) {
  if (typeof path !== 'string' || !path) return
  return /[\t\r\n]/.test(path) ? JSON.stringify(path) : path
}

function fileHeader(path: unknown, kind: Value) {
  const name = pathOf(path)
  if (!name) return
  switch (kind.type) {
    case 'add':
      return '新增 ' + name
    case 'delete':
      return '删除 ' + name
    case 'update': {
      if (kind.move_path == null) return '修改 ' + name
      const target = pathOf(kind.move_path)
      if (target) return '修改 ' + name + ' → ' + target
    }
  }
}

function field(kind: Kind, value: string | undefined): ToolContentBlock[] {
  return value === undefined
    ? [{ kind, state: 'missing' }]
    : parts(append(kind, value, HISTORY_FIELD_BYTES))
}

/** 对上游单个大数组先限定处理量，以免构造大量稍后必定丢弃的小块。 */
function list(kind: Kind, rows: unknown[], convert: (row: Value) => ToolContentBlock[]) {
  const blocks: ToolContentBlock[] = []
  for (let i = 0; i < rows.length; i++) {
    if (i === BLOCKS / 2 && rows.length > BLOCKS) {
      blocks.push({ kind, state: 'omitted' })
      i = rows.length - BLOCKS / 2
    }
    blocks.push(...convert(record(rows[i])))
  }
  return blocks
}

function changes(rows: unknown): ToolContentBlock[] {
  if (!Array.isArray(rows)) return [{ kind: 'change', state: 'missing' }]
  if (!rows.length) return [{ kind: 'change', state: 'empty' }]
  return list('change', rows, ({ path, kind, diff }) => {
    const title = fileHeader(path, record(kind))
    if (!title) return [{ kind: 'change', state: 'missing' }]
    if (typeof diff !== 'string')
      return [...field('change', title), { kind: 'change', state: 'missing' }]
    return field('change', title + '\n' + diff)
  })
}

function results(item: Value): ToolContentBlock[] {
  const result = record(item.result)
  const blocks: ToolContentBlock[] = []
  if (Array.isArray(result.content)) {
    blocks.push(
      ...list('result', result.content, (block) =>
        block.type === 'text'
          ? field('result', string(block.text))
          : [{ kind: 'result', state: 'not_supported' }],
      ),
    )
  } else if (item.result != null) blocks.push({ kind: 'result', state: 'missing' })
  if (result.structuredContent != null)
    blocks.push(...field('result', json(result.structuredContent)))
  if (item.error != null) blocks.push(...field('error', string(record(item.error).message)))
  if (!blocks.length) {
    if (item.status === 'failed') blocks.push({ kind: 'error', state: 'missing' })
    else blocks.push({ kind: 'result', state: Array.isArray(result.content) ? 'empty' : 'missing' })
  }
  return blocks
}

function detail(
  source: ToolDetail['source'],
  blocks: ToolContentBlock[],
  partial = false,
): ToolDetail {
  const missing =
    partial || blocks.some((b) => b.state === 'missing' || b.state === 'not_supported')
  if (blocks.length > BLOCKS) {
    const first = BLOCKS / 2
    blocks.splice(first, blocks.length - BLOCKS + 1, {
      kind: blocks[first]!.kind,
      state: 'omitted',
    })
  }
  return {
    source,
    capturedAt: new Date().toISOString(),
    nativeCoverage: missing ? 'partial' : 'unknown',
    truncated: blocks.some((b) => b.state === 'omitted'),
    blocks,
  }
}

/** 只在核实过归属和加载状态后调用。命令与结果分开，防止误把输入当作输出。 */
export function historyContent(item: Value): ToolDetail | undefined {
  if (item.status !== 'completed' && item.status !== 'failed' && item.status !== 'declined') return
  const partial = item.outputTruncated === true || item.truncated === true
  let result: ToolDetail
  switch (item.type) {
    case 'commandExecution': {
      const { exitCode } = item
      result = detail(
        'history',
        [
          ...field('command', string(item.command)),
          ...field('output', string(item.aggregatedOutput)),
        ],
        partial,
      )
      if (
        typeof exitCode === 'number' &&
        Number.isInteger(exitCode) &&
        exitCode >= -2147483648 &&
        exitCode <= 2147483647
      )
        result.exitCode = exitCode
      break
    }
    case 'fileChange':
      return detail('history', changes(item.changes), partial)
    case 'mcpToolCall':
      result = detail(
        'history',
        [...field('arguments', argumentsOf(item)), ...results(item)],
        partial,
      )
      break
    default:
      return
  }
  const { durationMs } = item
  if (typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0)
    result.durationMs = durationMs
  return result
}

function paths(note: Value) {
  if (!Array.isArray(note.locations)) return
  const files = (note.locations as unknown[]).map((loc) => pathOf(record(loc).path))
  if (files.length && files.every(Boolean)) return files.join('\n')
}
function commandOf(note: Value) {
  const { command } = record(note.rawInput)
  if (Array.isArray(command) && command.every((v) => typeof v === 'string')) return json(command)
  return string(command)
}
function patch(note: Value) {
  if (!Array.isArray(note.content)) return
  const chunks: string[] = []
  for (const block of note.content as unknown[]) {
    if (!isRecord(block) || block.type !== 'diff') continue
    const { oldText, newText, path } = block
    const kind = record(block._meta).kind ?? 'update'
    const header = fileHeader(path, { type: kind })
    if (!header || typeof newText !== 'string' || (oldText != null && typeof oldText !== 'string'))
      continue
    chunks.push(header)
    if (typeof oldText === 'string') chunks.push('-' + oldText.replaceAll('\n', '\n-'))
    if (kind !== 'delete') chunks.push('+' + newText.replaceAll('\n', '\n+'))
  }
  if (chunks.length) return chunks.join('\n')
}

type Snapshot = {
  identity: string
  type: ToolItemType
  input?: Fragment
  output?: Fragment
  lost?: boolean
}
const weight = (s: Snapshot) => byteSize(s.input) + byteSize(s.output) + s.identity.length + 512

function collect(s: Snapshot, note: Value) {
  const command = s.type === 'commandExecution' ? commandOf(note) : undefined
  const input =
    s.type === 'mcpToolCall' ? argumentsOf(record(note.rawInput)) : (command ?? paths(note))
  if (input !== undefined && (command !== undefined || s.input?.kind !== 'command'))
    s.input = append(command === undefined ? 'arguments' : 'command', input, RUNTIME_BYTES / 2)
  const limit = RUNTIME_BYTES - byteSize(s.input)
  const meta = record(note._meta)
  if (s.type === 'fileChange') {
    const diff = patch(note)
    if (diff !== undefined) s.output = append('change', diff, limit)
  } else if (s.type === 'mcpToolCall') {
    const step = string(record(meta.mcp_output_delta).data)
    if (step !== undefined)
      s.output = append('output', s.output ? '\n' + step : step, limit, s.output)
  } else {
    // 2.18.0 对两个键都逐次推送增量。显式整段输出则替换已有内容。
    const whole = string(record(note.rawOutput).aggregatedOutput)
    const chunk = record(meta.terminal_output_delta ?? meta.terminal_output)
    if (whole !== undefined) s.output = append('output', whole, limit)
    else if (chunk.terminal_id === note.toolCallId && typeof chunk.data === 'string')
      s.output = append('output', chunk.data, limit, s.output)
  }
  if (s.output && byteSize(s.output) > limit) s.output = append(s.output.kind, '', limit, s.output)
}

/** 驱动共享一份，存正在执行的片段。按最近更新顺序释放，空条目也占预算。 */
export class RuntimeContent {
  private readonly entries = new Map<string, Snapshot>()
  private readonly evicted = new Set<string>()
  private bytes = 0
  observe(row: ToolActivity, note: Value) {
    const { callKey, ref, summary } = row
    const { itemType } = ref
    if (
      !itemType ||
      !toolIdentifier(ref.itemId) ||
      !toolIdentifier(callKey) ||
      !toolIdentifier(row.executionId) ||
      !toolIdentifier(ref.threadId) ||
      !toolIdentifier(ref.scopeId) ||
      row.late ||
      row.replayed ||
      (ref.state !== 'pending' && ref.state !== 'confirmed') ||
      (summary.status !== 'pending' && summary.status !== 'running')
    ) {
      this.clear(callKey)
      return
    }
    if (ref.itemId !== note.toolCallId) return
    const identity = JSON.stringify([
      row.executionId,
      ref.threadId,
      ref.scopeId,
      ref.itemId,
      itemType,
    ])
    const s: Snapshot = this.entries.get(callKey) ?? {
      identity,
      type: itemType,
      lost: this.evicted.has(callKey),
    }
    this.clear(callKey)
    if (s.identity !== identity) return
    collect(s, note)
    this.bytes += weight(s)
    this.entries.set(callKey, s)
    // 只留下有界的编号。若同一调用稍后又有增量，先标明中间的缺口。
    while (this.bytes + this.evicted.size * 192 > MACHINE_BYTES || this.entries.size > 4096) {
      const key = this.entries.keys().next().value!
      this.clear(key)
      this.evicted.add(key)
      if (this.evicted.size > 4096) this.evicted.delete(this.evicted.keys().next().value!)
    }
  }

  read(callKey: string): ToolDetail | undefined {
    const s = this.entries.get(callKey)
    if (!s) return
    const blocks: ToolContentBlock[] = s.input
      ? parts(s.input)
      : [{ kind: 'arguments', state: 'not_received' }]
    if (s.lost)
      blocks.push({ kind: s.type === 'fileChange' ? 'change' : 'output', state: 'omitted' })
    if (s.output) blocks.push(...parts(s.output))
    else if (!s.lost)
      blocks.push({ kind: s.type === 'fileChange' ? 'change' : 'output', state: 'not_received' })
    return detail('runtime', blocks)
  }

  clear(callKey: string) {
    this.evicted.delete(callKey)
    const s = this.entries.get(callKey)
    if (!s) return
    this.entries.delete(callKey)
    this.bytes -= weight(s)
  }
}
