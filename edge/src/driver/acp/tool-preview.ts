import { safeToolPreview, type ToolSummary } from '@nerveagents/protocol'
import { isRecord } from './wire.js'

const MAX_BYTES = 64 * 1024
const MAX_CHARS = 320
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value)

// 字符串已经是原命令。参数数组里的空格、通配符和管道符则属于单个参数，
// 用单引号保留边界。仅供展示，不执行，也不把拼接结果用于判断工具类型。
function commandText(command: unknown) {
  if (typeof command === 'string')
    return command.length <= MAX_BYTES && Buffer.byteLength(command) <= MAX_BYTES
      ? command
      : undefined
  if (!Array.isArray(command) || !command.length || command.length > MAX_BYTES) return
  let remaining = MAX_BYTES
  const words: string[] = []
  for (const value of command as unknown[]) {
    if (typeof value !== 'string' || value.length > remaining) return
    if (!words.length && !value.trim()) return
    const word = /^[A-Za-z0-9_@%+,./:=-]+$/.test(value)
      ? value
      : "'" + value.replaceAll("'", "'\\''") + "'"
    remaining -= Buffer.byteLength(word) + (words.length ? 1 : 0)
    if (remaining < 0) return
    words.push(word)
  }
  return words.join(' ')
}

export function initialPreview(note: Record<string, unknown>, summary: ToolSummary) {
  if (!isRecord(note.rawInput)) return
  const input = note.rawInput
  if (summary.action === 'external') {
    if (!identifier(input.server) || !identifier(input.tool)) return
    const name = input.server + ': ' + input.tool
    return safeToolPreview(name) ? name : undefined
  }
  if (!['run_command', 'git_status', 'run_test', 'search'].includes(summary.action)) return
  if (note.kind === 'read' && summary.hint !== 'ls_files' && summary.hint !== 'rg_files') return
  // 网页搜索和动态工具可能也带 kind=search/execute；不能借用其查询或参数。
  if ('query' in input || 'action' in input || input.type === 'webSearch' || 'arguments' in input)
    return
  const text = commandText(input.command)
  if (!text) return
  const end = text.search(/[\r\n]/)
  const line = end < 0 ? text : text.slice(0, end)
  // 整行先查，避免裁到一半时漏掉行尾的敏感标志，再核对实际入队的文字。
  if (!safeToolPreview(line)) return
  const points = Array.from(line)
  if (end < 0 && points.length <= MAX_CHARS) return line
  const clipped = points.slice(0, MAX_CHARS - 1).join('') + '…'
  return safeToolPreview(clipped) ? clipped : undefined
}
