// 只从 Codex 的结构化字段提取事实。审批、标题、命令文字和输出正文均不是文件目标。
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import type { ToolAction, ToolItemType, ToolStatus } from '@nerveagents/protocol'
import { isRecord } from './wire.js'

type Note = Record<string, unknown>
const object = (value: unknown): Note => (isRecord(value) ? value : {})

export function systemEvent(id: string, u: Note) {
  const input = object(u.rawInput)
  return (
    /^(?:plan-review:|guardian_assessment:|async-question-reply:|mcp_startup\.|fuzzyFileSearch\.|elicitation-)/.test(
      id,
    ) ||
    u.kind === 'think' ||
    u.kind === 'switch_mode' ||
    (typeof input.activityKind === 'string' && typeof input.agentThreadId === 'string')
  )
}

// 不分词、不解 shell 引号。只有无歧义的直接参数数组才进一步细分。
function commandAction(command: unknown): ToolAction {
  if (Array.isArray(command) && command.length === 2) {
    const [program, verb] = command as unknown[]
    if (program === 'git' && verb === 'status') return 'git_status'
    if (
      verb === 'test' &&
      (program === 'npm' || program === 'pnpm' || program === 'go' || program === 'cargo')
    )
      return 'run_test'
  }
  return 'run_command'
}

type Operation = { action: ToolAction; itemType?: ToolItemType }

// 网页搜索在重放时可能省略 type，但仍有 query 和 action。两种搜索不能共用原生引用。
export function localSearchInput(input: Note) {
  return (
    !('type' in input || 'query' in input || 'action' in input || 'arguments' in input) &&
    (input.commandAction === undefined || input.commandAction === 'search')
  )
}

export function operation(u: Note): Operation {
  const input = object(u.rawInput)
  const meta = object(u._meta)
  if (
    meta.is_mcp_tool_call === true ||
    (typeof input.server === 'string' && typeof input.tool === 'string')
  ) {
    return { action: 'external', itemType: 'mcpToolCall' }
  }
  if (u.kind === 'edit' || u.kind === 'delete' || u.kind === 'move')
    return { action: 'change_file', itemType: 'fileChange' }
  if (u.kind === 'read') {
    if (u.name === 'view_image') return { action: 'other' }
    // codex-acp 的单个读取才报位置。列目录也叫 read，但没有文件位置。
    const file = Array.isArray(u.locations) && u.locations.length === 1
    return { action: file ? 'read_file' : 'run_command', itemType: 'commandExecution' }
  }
  if (u.kind === 'search') {
    // 仅适配器从原生命令转交的单动作能在首报确定类型。旧版仍等退出码。
    if (
      u.sessionUpdate === 'tool_call' &&
      input.commandAction === 'search' &&
      typeof input.command === 'string' &&
      input.command.trim() &&
      localSearchInput(input)
    )
      return { action: 'search', itemType: 'commandExecution' }
    return { action: 'search' }
  }
  if (
    u.name === 'wait_agent' ||
    u.name === 'wait' ||
    (u.kind === 'other' && Number.isSafeInteger(input.durationMs))
  )
    return { action: 'wait' }
  if (
    u.name === 'spawn_agent' ||
    (u.kind === 'other' &&
      typeof input.senderThreadId === 'string' &&
      Array.isArray(input.receiverThreadIds) &&
      typeof input.prompt === 'string' &&
      input.prompt.trim().length > 0)
  ) {
    return { action: 'delegate' }
  }
  if (
    (u.kind === 'execute' && (typeof input.command === 'string' || Array.isArray(input.command))) ||
    isRecord(meta.terminal_info) ||
    isRecord(meta.terminal_exit) ||
    (u.sessionUpdate === 'tool_call_update' && Number.isInteger(object(u.rawOutput).exit_code))
  ) {
    return { action: commandAction(input.command), itemType: 'commandExecution' }
  }
  return { action: 'other' }
}

/** 缺少开始通知时，不以单独的进度、审批答复或适配器合成的失败创建工具行。 */
export function independentEnd(id: string, u: Note, op: Operation) {
  if (u.status !== 'completed' && u.status !== 'failed' && u.status !== 'cancelled') return false
  const terminal = object(u._meta).terminal_exit
  if (terminal !== undefined)
    return (
      isRecord(terminal) && terminal.terminal_id === id && Number.isSafeInteger(terminal.exit_code)
    )
  return (
    !!op.itemType || op.action !== 'other' || (typeof u.name === 'string' && isRecord(u.rawInput))
  )
}

// 只在驱动内存中核对结束通知，不把命令、输出或退出码放入概览。
// 同号命令重叠时 ACP 可能只报一次开始，但先后给出终端与非终端两份结束。
// 即使两次都成功也无法确认原生历史保留了哪一份。
export type ExitContext = {
  source?: 'terminal' | 'failedRead'
  result?: { terminal: boolean; code: number; explicit: boolean }
  conflict?: true
}
export function exitContext(
  u: Note,
  earlier?: ExitContext,
  settled = false,
): ExitContext | undefined {
  const meta = object(u._meta)
  const terminal = meta.terminal_exit
  const hasTerminal = terminal !== undefined
  let context = earlier
  if (meta.terminal_info !== undefined || hasTerminal) {
    if (earlier?.source !== 'terminal') context = { ...earlier, source: 'terminal' }
  } else if (
    !earlier &&
    u.sessionUpdate === 'tool_call' &&
    u.status === 'failed' &&
    ((u.kind === 'read' && u.name !== 'view_image') || u.kind === 'search')
  ) {
    // 重放无终端读取时，适配器只在首报给出 failed，下一条仅有退出码。
    context = { source: 'failedRead' }
  }
  if (
    hasTerminal &&
    (!isRecord(terminal) || terminal.terminal_id !== u.toolCallId || terminal.signal != null)
  )
    return context
  const code = object(hasTerminal ? terminal : u.rawOutput).exit_code
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || code < -1) return context
  const result = context?.result
  const explicit = u.status === 'completed' || u.status === 'failed'
  // 同号更新会省略未变化的 status。首次也可能不带状态，此时只记能独立
  // 判定的退出。两次都无状态且证据相同，仍按原通知重发处理。
  const repeated =
    settled && result && u.sessionUpdate === 'tool_call_update' && u.status === undefined
  if (!explicit && !repeated) {
    const status = hasTerminal ? exited(code, u.status) : failedReadExit(u, context, code)
    if (!status) return context
  }
  if (!result) return { ...context, result: { terminal: hasTerminal, code, explicit } }
  if ((repeated && result.explicit) || result.terminal !== hasTerminal || result.code !== code)
    return { ...context, conflict: true }
  return context
}

function failedReadExit(u: Note, context: ExitContext | undefined, code: unknown) {
  if (
    context?.source === 'failedRead' &&
    u.status === undefined &&
    u.sessionUpdate === 'tool_call_update'
  )
    return exited(code, 'failed')
}

export function statusOf(
  id: string,
  u: Note,
  kind: ToolItemType | undefined,
  cancelling: boolean,
  context?: ExitContext,
): ToolStatus | undefined {
  const output = object(u.rawOutput)
  const terminal = object(u._meta).terminal_exit
  if (kind === 'mcpToolCall') {
    if (isRecord(output.error) || object(output.result).isError === true) return 'failed'
    // 2.18.0 转发工具返回的失败结果时省略 isError。明确的失败状态和实际结果要同时存在。
    if (u.status === 'failed' && Array.isArray(object(output.result).content)) return 'failed'
  } else if (terminal !== undefined) {
    if (kind !== 'commandExecution' || !isRecord(terminal) || terminal.terminal_id !== id) return
    if (terminal.signal !== null && terminal.signal !== undefined) return
    if (terminal.exit_code === -1 && cancelling && u.status === 'failed') return 'cancelled'
    return exited(terminal.exit_code, u.status)
  } else if (kind === 'commandExecution' && Object.hasOwn(output, 'exit_code')) {
    if (context?.source === 'terminal') return
    if (u.status === 'completed' || u.status === 'failed') return exited(output.exit_code, u.status)
    return failedReadExit(u, context, output.exit_code)
  }
  switch (u.status) {
    case 'pending':
      return 'pending'
    case 'in_progress':
      return 'running'
    case 'completed':
      return 'succeeded'
    case 'cancelled':
      return 'cancelled'
    // 拒绝、强关、未完成都可能被报成 failed。等本次工具的可靠结果。
    default:
      return
  }
}

function exited(code: unknown, status: unknown): ToolStatus | undefined {
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || code < 0) return
  if (code === 0) return status === 'failed' ? undefined : 'succeeded'
  return 'failed'
}

type File = { path: string; cwd?: string; creating: boolean }
export type Target = { fileCount: number; file?: File }

/** 首报中本次操作的完整文件集合。普通更新中的单个位置只算提示。 */
export function targetOf(u: Note, action: ToolAction): Target | undefined {
  if (u.sessionUpdate !== 'tool_call' || (action !== 'read_file' && action !== 'change_file'))
    return
  const places = new Set<string>()
  if (Array.isArray(u.locations)) {
    for (const item of u.locations as unknown[]) {
      if (!isRecord(item) || typeof item.path !== 'string' || !item.path) return
      places.add(item.path)
    }
  }
  const diffs = new Set<string>()
  let creating = false
  let moving = false
  let deleting = false
  if (action === 'change_file' && Array.isArray(u.content)) {
    for (const diff of u.content as unknown[]) {
      if (!isRecord(diff) || diff.type !== 'diff') continue
      if (typeof diff.path !== 'string' || !diff.path) return
      const meta = object(diff._meta)
      const oldPath = object(meta.diff_git_patch).oldPath
      if (meta.kind === 'update') {
        if (typeof oldPath === 'string' && oldPath !== diff.path) {
          places.delete(oldPath)
          moving = true
        }
        // ACP v1 的纯改名以空改动和起止两处位置表示。
        if (
          diff.newText === '' &&
          diff.oldText === '' &&
          places.size === 2 &&
          places.has(diff.path)
        ) {
          places.clear()
          moving = true
        }
      }
      creating ||= meta.kind === 'add'
      deleting ||= meta.kind === 'delete'
      diffs.add(diff.path)
    }
  }
  // 可能漏掉了过大的改动，也可能是改名，不能把位置数当文件数。
  if (diffs.size && [...places].some((path) => !diffs.has(path))) return
  const files = diffs.size ? diffs : places
  if (!files.size || (!diffs.size && files.size > 1)) return
  if (files.size > 1 || moving || u.kind === 'move') return { fileCount: files.size }
  if ((deleting || u.kind === 'delete') && (u.status === 'completed' || u.status === 'failed'))
    return { fileCount: 1 }
  const cwd = object(u.rawInput).cwd
  const path = [...files][0]!
  return { fileCount: 1, file: { path, creating, ...(typeof cwd === 'string' && { cwd }) } }
}

const unsafe = /[\\:\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufffd]/u
function safe(path: string) {
  return (
    !unsafe.test(path) && !path.split('/').some((part) => !part || part === '.' || part === '..')
  )
}

/** 仅核实元数据，不打开文件。路径未经检查前不能用 join 抹掉上级跳转或空段。 */
export async function projectPath(root: string, file: File): Promise<string | undefined> {
  try {
    const { path, cwd, creating } = file
    if (!isAbsolute(root) || !safe(isAbsolute(path) ? path.slice(1) : path)) return
    if (!isAbsolute(path) && (!cwd || !isAbsolute(cwd) || !safe(cwd.slice(1)))) return
    const absolute = isAbsolute(path) ? path : join(cwd!, path)
    const target = relative(root, absolute)
    if (!safe(target) || Buffer.byteLength(target) > 512) return
    const realRoot = await realpath(root)
    const info = await lstat(absolute).catch((error: unknown) => {
      if (creating && isRecord(error) && error.code === 'ENOENT') return
      throw error
    })
    if (info && !info.isFile()) return
    const actual = info
      ? await realpath(absolute)
      : join(await realpath(dirname(absolute)), basename(absolute))
    // 不把链接解析成另一个可持久化的名字，也不能借同名前缀越界。
    if (actual === join(realRoot, target)) return target
  } catch {
    // 元数据不可读或文件已删除，仍能报告操作及可信数量。
  }
}
