// 把 ACP 的更新翻成我们的事件。这里不碰连接和进程，只记自己攒下的状态。
// 传进来的是线路上的原样数据，每个字段都先检查再用：不认识的东西忽略，不报错
import { randomUUID } from 'node:crypto'
import { constants } from 'node:os'
import { RequestError } from '@agentclientprotocol/sdk'
import type { ApprovalDetail, ApprovalOption, Usage } from '@nerveagents/protocol'
import { segmentId } from '../segments.js'
import type { DriverEvent, ToolActivity } from '../types.js'
import { systemEvent } from './tool-summary.js'
import { ToolTracker, type ToolScope } from './tool-tracker.js'
import { isRecord } from './wire.js'
export { isRecord } from './wire.js'

type Diff = NonNullable<ApprovalDetail['diffs']>[number]

type ToolState = {
  kind: string
  title: string
  command?: string
  cwd?: string
  /** 最近一次的 `rawInput`，不混入仅为概览补充的字段 */
  input?: unknown
  /** 最近一次的 `content` 里的改动和 `locations`，原样 */
  changes?: unknown[]
  locations?: unknown[]
}

/** 给用户看的审批 */
type ShownApproval = {
  toolKind: string
  title: string
  detail: ApprovalDetail
  options: ApprovalOption[]
}

export type TurnResult = { response: unknown } | { error: string }

const MESSAGE_LIMIT = 500
// 长度都有上限，很长的文字里找起来也不会慢
const EMAIL = /[^\s@<>()[\]{}"`,;:=/\\]{1,64}@[\p{L}\p{N}_-]{1,63}(?:\.[\p{L}\p{N}_-]{1,63})+/gu

// Codex 的适配器用它表示 CLI 没了，自己还在
const CLI_GONE = 1001

/** 是不是 CLI 没了，是的话说它怎么没的。适配器的说明里带着 CLI 的错误输出，不用 */
export function cliExit(error: unknown): string | undefined {
  if (!(error instanceof RequestError) || error.code !== CLI_GONE) return undefined
  const { signal, exitCode } = isRecord(error.data) ? error.data : {}
  const known = typeof signal === 'string' && Object.hasOwn(constants.signals, signal)
  const how = known
    ? `signal ${signal}`
    : Number.isInteger(exitCode)
      ? `code ${exitCode}`
      : 'unknown'
  return `agent CLI exited (${how})`
}

/** agent 报错时给用户看的说明。里面可能带账号邮箱，换掉之后才能截断 */
export function agentText(error: unknown): string {
  if (!(error instanceof Error)) return 'request failed'
  const gone = cliExit(error)
  if (gone !== undefined) return gone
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

const isOptionKind = (value: unknown): value is ApprovalOption['kind'] =>
  value === 'allow_once' ||
  value === 'allow_always' ||
  value === 'reject_once' ||
  value === 'reject_always'

/** 能选的选项。没有编号、种类不认识的选不了 */
function optionOf(option: unknown): ApprovalOption | undefined {
  if (!isRecord(option)) return undefined
  const { optionId, kind, name } = option
  if (typeof optionId !== 'string' || optionId === '' || !isOptionKind(kind)) return undefined
  return { optionId, kind, label: text(name) ?? optionId }
}

/** 列表原样，单独一项当作只有一项的列表，没有就是空的 */
const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]

const isGiven = (value: unknown) => value !== undefined && value !== null

const isChange = (item: unknown) => isRecord(item) && item.type === 'diff'

/** 删除文件和清空文件的内容一样，适配器只在自己的标记里区分 */
const markOf = ({ _meta }: Record<string, unknown>) =>
  isRecord(_meta) && _meta.kind === 'delete' ? { deleted: true as const } : {}

/** 看得懂的改动。缺了路径或内容、内容不是文字的都不算 */
function diffOf(item: unknown): Diff | undefined {
  if (!isRecord(item) || !isChange(item)) return undefined
  const { path, oldText, newText } = item
  if (typeof path !== 'string' || path === '' || typeof newText !== 'string') return undefined
  if (isGiven(oldText) && typeof oldText !== 'string') return undefined
  return { path, oldText: text(oldText) ?? null, newText, ...markOf(item) }
}

const pathOf = (location: unknown) => (isRecord(location) && text(location.path)) || undefined

const json = (value: unknown) => JSON.stringify(value, null, 2)

/** 审批请求里的东西写成 JSON。`_meta` 是适配器自己的标记，不显示 */
const noteOf = (value: unknown) =>
  JSON.stringify(value, (key, part: unknown) => (key === '_meta' ? undefined : part), 2)

const isText = (value: unknown) => typeof value === 'string'
const isAny = () => true

/** 每一种东西里认识的字段和它该有的样子：不是单独显示了，就是不用显示。别的都要让人看到 */
type Known = Record<string, (value: unknown) => boolean>
const REQUEST: Known = { sessionId: isText, toolCall: isRecord, options: Array.isArray }
const TOOL_CALL: Known = {
  ...{ toolCallId: isText, title: isText, kind: isText, status: isText },
  // 工具在 agent 内部的名字，标题已经说清楚了
  name: isText,
  // 这三样里面的另外看
  ...{ content: isAny, locations: isAny, rawInput: isAny },
}
const DIFF: Known = { type: isText, path: isText, oldText: isAny, newText: isText }
const CONTENT: Known = { type: isText, content: isRecord }
const TEXT: Known = { type: isText, text: isText }
// 终端只是输出要显示在哪里
const TERMINAL: Known = { type: isText, terminalId: isText }
const LOCATION: Known = { path: isText, line: Number.isInteger }
const OPTION: Known = { optionId: isText, name: isText, kind: isText }
/** 这几个字段说明是哪一项，和不认识的字段写在一起 */
const NAMES = ['type', 'path', 'optionId']

/** `item` 里不认识的字段，没有就是空的 */
function unknownIn(item: Record<string, unknown>, known: Known): string[] {
  const isKnown = (key: string, value: unknown) =>
    key === '_meta' || (Object.hasOwn(known, key) && (!isGiven(value) || known[key]!(value)))
  const fields = Object.entries(item)
  if (fields.every(([key, value]) => isKnown(key, value))) return []
  const shown = fields.filter(([key, value]) => NAMES.includes(key) || !isKnown(key, value))
  return [noteOf(Object.fromEntries(shown))]
}

/** `content` 里的一项除了改动以外要显示的：文字，和看不懂的部分 */
function contentNotes(item: unknown): string[] {
  if (!isRecord(item)) return [noteOf(item)]
  if (isChange(item)) {
    return diffOf(item) ? unknownIn(item, DIFF) : [noteOf({ ...item, ...markOf(item) })]
  }
  if (item.type === 'terminal') return unknownIn(item, TERMINAL)
  const block = item.type === 'content' ? item.content : undefined
  if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') {
    return [noteOf(item)]
  }
  return [block.text, ...unknownIn(item, CONTENT), ...unknownIn(block, TEXT)]
}

const locationNotes = (location: unknown) =>
  isRecord(location) && pathOf(location) !== undefined
    ? unknownIn(location, LOCATION)
    : [noteOf(location)]

const optionNotes = (option: unknown) =>
  isRecord(option) && optionOf(option) ? unknownIn(option, OPTION) : []

/** 攒下的和请求自己的合起来。请求把攒下的又说了一遍的，只算一次 */
function together(before: unknown[] = [], own: unknown[]): unknown[] {
  if (before.length === 0 || own.length === 0) return [...before, ...own]
  const seen = new Set(before.map((item) => JSON.stringify(item)))
  return [...before, ...own.filter((item) => !seen.has(JSON.stringify(item)))]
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

// codex-acp 补丁在工具通知中补齐原命令和工作目录。它们可用于概览和运行时详情，
// 不能让只带编号的审批继承这三个字段。审批请求自己的输入不走这个过滤。
function approvalInput(kind: string, update: Record<string, unknown>) {
  const input = update.rawInput
  if (!isRecord(input)) return input
  const { commandAction } = input
  if (
    (isRecord(update._meta) && update._meta.is_mcp_tool_call === true) ||
    (typeof input.server === 'string' && typeof input.tool === 'string') ||
    !(
      (kind === 'read' && (commandAction === 'read' || commandAction === 'listFiles')) ||
      (kind === 'search' && commandAction === 'search')
    )
  )
    return input
  const remaining = { ...input }
  delete remaining.command
  delete remaining.cwd
  delete remaining.commandAction
  return remaining
}

/** 更新里有的字段才覆盖 */
function merge(
  before: ToolState | undefined,
  update: Record<string, unknown>,
  source: 'tool' | 'request',
): ToolState {
  const state: ToolState = { ...(before ?? { kind: 'other', title: '' }) }
  state.kind = text(update.kind) ?? state.kind
  state.title = text(update.title) ?? state.title
  const input = source === 'tool' ? approvalInput(state.kind, update) : update.rawInput
  if (isGiven(input)) state.input = input
  if (isRecord(input)) {
    const command = text(input.command)
    const cwd = text(input.cwd)
    if (command !== undefined) state.command = command
    if (cwd) state.cwd = cwd
  }
  // 别的内容是工具的输出，不留
  if (isGiven(update.content)) state.changes = listOf(update.content).filter(isChange)
  if (isGiven(update.locations)) state.locations = listOf(update.locations)
  return state
}

/** 审批请求和之前的工具调用合起来。用户同意的每一样东西都要在这里面 */
function shownApproval(
  request: Record<string, unknown>,
  known: ToolState | undefined,
): ShownApproval | undefined {
  // 不能让未知选项的编号被过滤掉之后，重号的另一项看起来可以安全选择。
  const options: ApprovalOption[] = []
  const hidden = new Set<unknown>()
  for (const item of listOf(request.options)) {
    const option = optionOf(item)
    if (option) options.push(option)
    else if (isRecord(item)) hidden.add(item.optionId)
  }
  if (options.some(({ optionId }) => hidden.has(optionId))) return

  const toolCall = isRecord(request.toolCall) ? request.toolCall : {}
  const { command, cwd, kind, title, input } = merge(known, toolCall, 'request')

  const content = listOf(toolCall.content)
  const changes = together(known?.changes, content.filter(isChange))
  const diffs = changes.flatMap((change) => diffOf(change) ?? [])
  const locations = together(known?.locations, listOf(toolCall.locations))
  // 改名的旧路径、适配器没有给出改动的文件，都只在这里看得到
  const shown = new Set(diffs.map(({ path }) => path))
  const touched = new Set(locations.flatMap((location) => pathOf(location) ?? []))
  const paths = [...touched].filter((path) => !shown.has(path))
  const own = content.flatMap(contentNotes)
  const said = new Set(own)
  const notes = [
    // 文字只取请求自己的，攒下的是工具的输出；攒下的改动里看不懂的也算
    ...own,
    ...(known?.changes ?? []).flatMap(contentNotes).filter((note) => !said.has(note)),
    ...locations.flatMap(locationNotes),
    ...unknownIn(toolCall, TOOL_CALL),
    ...listOf(request.options).flatMap(optionNotes),
    ...unknownIn(request, REQUEST),
  ].filter((note) => note !== '')
  // MCP 工具的审批只带工具调用的编号，参数在攒下的那一份里
  const otherInput = otherInputOf(input)
  return {
    toolKind: kind,
    title,
    detail: {
      ...(command !== undefined && { command }),
      ...(cwd !== undefined && { cwd }),
      ...(diffs.length > 0 && { diffs }),
      ...(paths.length > 0 && { paths }),
      ...(notes.length > 0 && { notes }),
      ...(otherInput !== undefined && { otherInput }),
    },
    options,
  }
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
  /** 未完成调用的审批素材，和可持久化的概览分开。 */
  private readonly tools = new Map<string, ToolState>()
  private readonly tracker: ToolTracker
  private scope: ToolScope = { executionId: randomUUID(), scopeId: randomUUID() }

  constructor(
    cwd?: string,
    emit: (event: ToolActivity) => void = () => {},
    private readonly progress?: (note: Record<string, unknown>) => void,
  ) {
    this.tracker = new ToolTracker(cwd, emit)
  }

  /** 只在已经核实的执行或阶段边界启动。单凭批准计划不足以切换阶段。 */
  begin(scope: ToolScope, known: readonly ToolActivity[] = []): void {
    this.scope = scope
    this.tracker.restore(scope, known)
  }

  remember(row: ToolActivity) {
    this.tracker.remember(row)
  }
  targetsChecked() {
    return this.tracker.targetsChecked()
  }

  cancelling() {
    this.tracker.cancelling()
  }

  late(update: Record<string, unknown>) {
    return this.tracker.late(update)
  }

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
   * 一个审批请求。`shown` 是给用户看的内容；写不成文字的没有，比如嵌套几万层、写出来太长的。
   * 请求本身不改攒下的内容
   */
  approval(request: unknown): {
    events: DriverEvent[]
    shown?: ShownApproval
    callKey?: string
    plan?: true
  } {
    const events = this.endMessage()
    try {
      const params = isRecord(request) ? request : {}
      const tool = isRecord(params.toolCall) ? params.toolCall : {}
      const id = text(tool.toolCallId)
      const matches = this.tracker.matchesApproval(tool)
      const shown = shownApproval(params, matches && id ? this.tools.get(id) : undefined)
      if (!shown) return { events }
      const plan =
        tool.kind === 'switch_mode' &&
        typeof tool.toolCallId === 'string' &&
        tool.toolCallId.startsWith('plan-review:') &&
        shown.options.some((o) => o.kind === 'allow_once' && o.optionId === 'implement_plan') &&
        shown.options.some((o) => o.kind === 'reject_once' && o.optionId === 'revise_plan')
      const callKey = matches && this.tracker.reserve(tool)
      return { events, shown, ...(plan && { plan: true }), ...(callKey && { callKey }) }
    } catch {
      return { events }
    }
  }

  /** 一个回合到头了：正在说的话结束，工具调用不再累积。重放里靠用户消息和应答认出这里 */
  boundary(): DriverEvent[] {
    return [...this.endMessage(), ...this.finishTools()]
  }

  /** 进程中断只关闭工具，不能把半条文字误作已完成的结论。 */
  finishTools() {
    this.tools.clear()
    return this.tracker.finish()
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
    const id = segmentId(base, segment)
    this.message = { base, id, unnamed: messageId === undefined }
    return this.message
  }

  private endMessage(): DriverEvent[] {
    if (!this.message) return []
    const { id } = this.message
    this.message = undefined
    return [{ type: 'message_done', messageId: id }]
  }

  private uncertainExecution?: string

  /** 丢失阶段边界也可能挡住真实开始通知。只报一次，不切开正在写的正文。 */
  toolGap(update: unknown): DriverEvent[] {
    const { executionId, replayed } = this.scope
    if (
      replayed ||
      this.uncertainExecution === executionId ||
      !isRecord(update) ||
      typeof update.toolCallId !== 'string' ||
      systemEvent(update.toolCallId, update)
    )
      return []
    this.uncertainExecution = executionId
    return [{ type: 'tool_gap', executionId }]
  }

  private tool(update: Record<string, unknown>): DriverEvent[] {
    const toolCallId = text(update.toolCallId)
    if (!toolCallId) return []
    const { events, approval, uncertain } = this.tracker.observe(this.scope, update)
    if (approval === 'keep')
      this.tools.set(toolCallId, merge(this.tools.get(toolCallId), update, 'tool'))
    if (approval === 'keep' && !events.length) this.progress?.(update)
    if (approval === 'drop') this.tools.delete(toolCallId)
    if (uncertain) return [...events, ...this.toolGap(update)]
    return events.some((e) => e.first) ? [...this.endMessage(), ...events] : events
  }
}
