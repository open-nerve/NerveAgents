// 把 ACP 的更新翻成我们的事件。这里不碰连接和进程，只记自己攒下的状态。
// 传进来的是线路上的原样数据，每个字段都先检查再用：不认识的东西忽略，不报错
import { randomUUID } from 'node:crypto'
import { RequestError } from '@agentclientprotocol/sdk'
import type { ApprovalDetail, ApprovalOption, Usage } from '@nerveagents/protocol'
import type { ActivityStatus, DriverEvent } from '../types.js'

type Diff = NonNullable<ApprovalDetail['diffs']>[number]

type ToolState = {
  kind: string
  title: string
  status: ActivityStatus
  command?: string
  cwd?: string
  /** 最近一次的 `rawInput`，原样 */
  input?: unknown
  diffs?: Diff[]
  paths?: string[]
}

export type TurnResult = { response: unknown } | { error: string }

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const MESSAGE_LIMIT = 500
// 长度都有上限，很长的文字里找起来也不会慢
const EMAIL = /[^\s@<>()[\]{}"`,;:=/\\]{1,64}@[\p{L}\p{N}_-]{1,63}(?:\.[\p{L}\p{N}_-]{1,63})+/gu

/** agent 报错时给用户看的说明。里面可能带账号邮箱，换掉之后才能截断 */
export function agentText(error: unknown): string {
  if (!(error instanceof Error)) return 'request failed'
  const data = error instanceof RequestError && isRecord(error.data) ? error.data : {}
  // 官方库把原因放在 details，Codex 的适配器在回合失败时放在 message。空的等于没有
  const reason = text(data.details) || text(data.message)
  const full = reason ? `${error.message}: ${reason}` : error.message
  const cut = full.replace(EMAIL, '…').slice(0, MESSAGE_LIMIT)
  // 不把一个字符切成两半
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}

const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
const count = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined

const isStatus = (value: unknown): value is ActivityStatus =>
  value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'failed'

const isOptionKind = (value: unknown): value is ApprovalOption['kind'] =>
  value === 'allow_once' ||
  value === 'allow_always' ||
  value === 'reject_once' ||
  value === 'reject_always'

export function approvalOptions(options: unknown): ApprovalOption[] {
  if (!Array.isArray(options)) return []
  return options.flatMap((option: unknown) => {
    if (!isRecord(option)) return []
    const { optionId, kind, name } = option
    if (typeof optionId !== 'string' || optionId === '' || !isOptionKind(kind)) return []
    return [{ optionId, kind, label: text(name) ?? optionId }]
  })
}

/** 列表原样，单独一项当作只有一项的列表，没有就是空的 */
const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]

const isGiven = (value: unknown) => value !== undefined && value !== null

/** 看得懂的改动。缺了路径或内容、内容不是文字的都不算 */
function diffOf(item: unknown): Diff | undefined {
  if (!isRecord(item) || item.type !== 'diff') return undefined
  const { path, oldText, newText } = item
  if (typeof path !== 'string' || path === '' || typeof newText !== 'string') return undefined
  if (isGiven(oldText) && typeof oldText !== 'string') return undefined
  return { path, oldText: text(oldText) ?? null, newText }
}

const diffsOf = (content: unknown) => listOf(content).flatMap((item) => diffOf(item) ?? [])

const pathOf = (location: unknown) => (isRecord(location) && text(location.path)) || undefined

const json = (value: unknown) => JSON.stringify(value, null, 2)

/** 审批请求里认识的字段。`name` 是工具在 agent 内部的名字，标题已经说清楚了 */
const REQUEST_FIELDS = new Set([
  ...['toolCallId', 'name', 'title', 'kind', 'status'],
  ...['content', 'locations', 'rawInput'],
])

/** 审批请求里的文字。改动和路径另外显示；别的看不懂的都写成 JSON，不能让人不知道 */
function notesOf(request: Record<string, unknown>): string[] {
  const notes = listOf(request.content).flatMap((item) => {
    // 终端只是输出要显示在哪里
    if (diffOf(item) || (isRecord(item) && item.type === 'terminal')) return []
    const block = isRecord(item) && item.type === 'content' ? item.content : undefined
    const plain = isRecord(block) && block.type === 'text' ? text(block.text) : undefined
    return plain ?? json(item)
  })
  const odd = listOf(request.locations).filter((location) => pathOf(location) === undefined)
  const unknown = Object.entries(request).filter(([key]) => !REQUEST_FIELDS.has(key))
  if (unknown.length > 0) odd.push(Object.fromEntries(unknown))
  return [...notes, ...odd.map(json)].filter((note) => note !== '')
}

/** 参数里除了已经单独显示的命令和目录，剩下的全部。不挑认识的字段 */
function otherInputOf(input: unknown): string | undefined {
  if (!isGiven(input)) return undefined
  if (!isRecord(input)) return json(input)
  const rest = Object.entries(input).filter(
    ([key, value]) =>
      !(key === 'command' && typeof value === 'string') && !(key === 'cwd' && text(value)),
  )
  return rest.length > 0 ? json(Object.fromEntries(rest)) : undefined
}

/** 更新里有的字段才覆盖 */
function merge(before: ToolState | undefined, update: Record<string, unknown>): ToolState {
  const state: ToolState = { ...(before ?? { kind: 'other', title: '', status: 'pending' }) }
  state.kind = text(update.kind) ?? state.kind
  state.title = text(update.title) ?? state.title
  if (isStatus(update.status)) state.status = update.status
  if (isGiven(update.rawInput)) state.input = update.rawInput
  if (isRecord(update.rawInput)) {
    const command = text(update.rawInput.command)
    const cwd = text(update.rawInput.cwd)
    if (command !== undefined) state.command = command
    if (cwd) state.cwd = cwd
  }
  if (isGiven(update.content)) state.diffs = diffsOf(update.content)
  if (isGiven(update.locations)) {
    state.paths = listOf(update.locations).flatMap((location) => pathOf(location) ?? [])
  }
  return state
}

function usageOf(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined
  const inputTokens = count(value.inputTokens)
  const outputTokens = count(value.outputTokens)
  const totalTokens = count(value.totalTokens)
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) {
    return undefined
  }
  return { inputTokens, outputTokens, totalTokens }
}

export class Translator {
  /** 还没结束的消息。base 是 agent 给的编号，没给的话是我们编的 */
  private message: { base: string; id: string; unnamed: boolean } | undefined
  /** 每个消息编号分过几段 */
  private readonly segments = new Map<string, number>()
  private readonly tools = new Map<string, ToolState>()

  update(update: unknown): DriverEvent[] {
    if (!isRecord(update)) return []
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        return this.chunk(update)
      case 'tool_call':
      case 'tool_call_update':
        return this.tool(update)
      case 'session_info_update': {
        const title = text(update.title)
        return title === undefined ? [] : [{ type: 'title_changed', title }]
      }
      case 'usage_update': {
        const used = count(update.used)
        const size = count(update.size)
        return used === undefined || size === undefined ? [] : [{ type: 'usage', used, size }]
      }
      default:
        return []
    }
  }

  /**
   * 审批请求里的 toolCall 和攒下的内容合起来。用户同意的每一样东西都要在这里面，
   * 请求本身不改攒下的内容
   */
  approval(toolCall: unknown): {
    events: DriverEvent[]
    toolKind: string
    title: string
    detail: ApprovalDetail
  } {
    const request = isRecord(toolCall) ? toolCall : {}
    const id = text(request.toolCallId)
    const known = id === undefined ? undefined : this.tools.get(id)
    const state = merge(known, request)
    const { command, cwd } = state
    // 请求带了别的内容（比如一段说明）时，改动仍然用攒下的
    const diffs = state.diffs?.length ? state.diffs : known?.diffs
    // 改名的旧路径、适配器没有给出改动的文件，都只在这里看得到
    const shown = new Set(diffs?.map(({ path }) => path))
    const touched = new Set([...(known?.paths ?? []), ...(state.paths ?? [])])
    const paths = [...touched].filter((path) => !shown.has(path))
    // 文字只取请求自己的，攒下的是工具的输出
    const notes = notesOf(request)
    // MCP 工具的审批只带工具调用的编号，参数在攒下的那一份里
    const otherInput = otherInputOf(state.input)
    return {
      events: this.endMessage(),
      toolKind: state.kind,
      title: state.title,
      detail: {
        ...(command !== undefined && { command }),
        ...(cwd !== undefined && { cwd }),
        ...(diffs?.length && { diffs }),
        ...(paths.length > 0 && { paths }),
        ...(notes.length > 0 && { notes }),
        ...(otherInput !== undefined && { otherInput }),
      },
    }
  }

  /** 一个回合到头了：正在说的话结束，工具调用不再累积。重放里靠用户消息和应答认出这里 */
  boundary(): DriverEvent[] {
    const events = this.endMessage()
    this.tools.clear()
    return events
  }

  turnEnd(result: TurnResult): DriverEvent[] {
    const events = this.boundary()
    if ('error' in result) {
      return [...events, { type: 'turn_end', reason: 'failed', message: result.error }]
    }
    const response = isRecord(result.response) ? result.response : {}
    const stopReason = text(response.stopReason) ?? 'unknown'
    const usage = usageOf(response.usage)
    const reason =
      stopReason === 'end_turn' ? 'completed' : stopReason === 'cancelled' ? 'cancelled' : 'failed'
    return [
      ...events,
      {
        type: 'turn_end',
        reason,
        ...(usage && { usage }),
        ...(reason === 'failed' && { message: stopReason }),
      },
    ]
  }

  private chunk(update: Record<string, unknown>): DriverEvent[] {
    const content = isRecord(update.content) ? update.content : {}
    const delta = content.type === 'text' ? text(content.text) : undefined
    if (!delta) return []
    const messageId = text(update.messageId) || undefined
    const open = this.message
    const same = messageId === undefined ? open?.unnamed : open?.base === messageId
    const events = same ? [] : this.endMessage()
    // 我们编的编号要跨适配器重启也不重复，所以用随机数
    const message = this.message ?? this.startMessage(messageId)
    return [...events, { type: 'message_delta', messageId: message.id, text: delta }]
  }

  private startMessage(messageId: string | undefined) {
    const base = messageId ?? `edge-${randomUUID()}`
    const segment = (this.segments.get(base) ?? 0) + 1
    this.segments.set(base, segment)
    const id = segment === 1 ? base : `${base}#${segment}`
    this.message = { base, id, unnamed: messageId === undefined }
    return this.message
  }

  private endMessage(): DriverEvent[] {
    if (!this.message) return []
    const { id } = this.message
    this.message = undefined
    return [{ type: 'message_done', messageId: id }]
  }

  private tool(update: Record<string, unknown>): DriverEvent[] {
    const toolCallId = text(update.toolCallId)
    if (!toolCallId) return []
    const before = this.tools.get(toolCallId)
    // 已知工具调用的进度更新不打断正在说的话
    const events = before && update.sessionUpdate === 'tool_call_update' ? [] : this.endMessage()
    const state = merge(before, update)
    this.tools.set(toolCallId, state)
    const { kind: toolKind, title, status } = state
    return [...events, { type: 'activity', toolCallId, toolKind, title, status }]
  }
}
