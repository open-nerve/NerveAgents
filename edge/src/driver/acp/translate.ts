// 把 ACP 的更新翻成我们的事件。这里不碰连接和进程，只记自己攒下的状态。
// 传进来的是线路上的原样数据，每个字段都先检查再用：不认识的东西忽略，不报错
import { randomUUID } from 'node:crypto'
import { RequestError } from '@agentclientprotocol/sdk'
import type { ApprovalDetail, ApprovalOption, Usage } from '@nerveagents/protocol'
import type { ActivityStatus, DriverEvent } from '../types.js'

type ToolState = {
  kind: string
  title: string
  status: ActivityStatus
  command?: string
  cwd?: string
  diffs?: NonNullable<ApprovalDetail['diffs']>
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
  // 官方库把原因放在 details，Codex 的适配器在回合失败时放在 message
  const reason = text(data.details) ?? text(data.message)
  const full = reason === undefined ? error.message : `${error.message}: ${reason}`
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

function diffsOf(content: unknown[]): NonNullable<ApprovalDetail['diffs']> {
  return content.flatMap((item) => {
    if (!isRecord(item) || item.type !== 'diff') return []
    const { path, oldText, newText } = item
    if (typeof path !== 'string' || path === '' || typeof newText !== 'string') return []
    return [{ path, oldText: text(oldText) ?? null, newText }]
  })
}

/** 更新里有的字段才覆盖 */
function merge(before: ToolState | undefined, update: Record<string, unknown>): ToolState {
  const state: ToolState = { ...(before ?? { kind: 'other', title: '', status: 'pending' }) }
  state.kind = text(update.kind) ?? state.kind
  state.title = text(update.title) ?? state.title
  if (isStatus(update.status)) state.status = update.status
  if (isRecord(update.rawInput)) {
    const command = text(update.rawInput.command)
    const cwd = text(update.rawInput.cwd)
    if (command !== undefined) state.command = command
    if (cwd) state.cwd = cwd
  }
  if (Array.isArray(update.content)) state.diffs = diffsOf(update.content)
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

  /** 审批请求里的 toolCall 和攒下的内容合起来。请求本身不改攒下的内容 */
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
    return {
      events: this.endMessage(),
      toolKind: state.kind,
      title: state.title,
      detail: {
        ...(command !== undefined && { command }),
        ...(cwd !== undefined && { cwd }),
        ...(diffs?.length && { diffs }),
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
