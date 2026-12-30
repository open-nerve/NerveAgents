import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ToolItemType, ToolRef, ToolSummary, ToolStatus } from '@nerveagents/protocol'
import type { ToolActivity } from '../types.js'
import { initialAction } from './tool-hint.js'
import { initialPreview } from './tool-preview.js'
import {
  exitContext,
  type ExitContext,
  independentEnd,
  operation,
  projectPath,
  statusOf,
  systemEvent,
  targetOf,
} from './tool-summary.js'
import { isRecord, toolIdentifier } from './wire.js'

export type ToolScope = {
  threadId?: string
  executionId: string
  scopeId: string
  replayed?: true
}

type Note = Record<string, unknown>
// execute 是通用审批类型，可能对应命令、读取或 MCP。
type Family = ToolItemType | 'execute' | undefined
function family(note: Note, op = operation(note)): Family {
  if (op.itemType) return op.itemType
  if (note.kind === 'execute' || note.kind === 'search') return 'execute'
  // 已经发过首报的命令审批会省略 kind，仍可携带命令输入。
  if (
    note.kind === undefined &&
    isRecord(note.rawInput) &&
    typeof note.rawInput.command === 'string'
  )
    return 'commandExecution'
}

function compatible(a: Family, b: Family) {
  if (!a || !b || a === b) return true
  if (a === 'fileChange' || b === 'fileChange') return false
  return a === 'execute' || b === 'execute'
}

type Entry = {
  row: ToolActivity
  family: Family
  exit: ExitContext | undefined
  started: boolean
  finished: boolean
  // 输入差异只用于本阶段内的比较，不进入事件或恢复信息。
  input?: string
  edits?: string
  locations?: string
  ambiguous?: true
  cancelling?: true
  target?: Pick<ToolSummary, 'fileCount' | 'path'>
}
type Observation = {
  uncertain?: true
  events: ToolActivity[]
  /** 与审批合并的内容只保留至该调用结束，绝不借给另一行。 */
  approval?: 'keep' | 'drop'
}

// 旧回合只保留有界的安全快照，超过窗口就不再认领无开始的通知。
const RECENT_LIMIT = 1024
const RECENT_MS = 60_000
const FILTER_BYTES = 64 * 1024

// 只增的位图记住淘汰过的编号。三处均命中时宁可放弃孤立终态，不能将旧通知认成新行。
function slots(id: string) {
  const digest = createHash('sha256').update(id).digest()
  return [0, 4, 8].map((offset) => {
    const bit = digest.readUInt32LE(offset) % (FILTER_BYTES * 8)
    return { index: bit >>> 3, mask: 1 << (bit & 7) }
  })
}

function signature(input: unknown) {
  if (!isRecord(input) && !Array.isArray(input)) return
  try {
    const canonical = JSON.stringify(input, (_key, part: unknown) =>
      isRecord(part)
        ? Object.fromEntries(
            Object.keys(part)
              .sort()
              .map((k) => [k, part[k]]),
          )
        : part,
    )
    return createHash('sha256').update(canonical).digest('hex')
  } catch {
    return
  }
}

function locations(note: Note) {
  if (!Array.isArray(note.locations) || !note.locations.length) return
  const paths = (note.locations as unknown[]).map((item) => (isRecord(item) ? item.path : null))
  if (!paths.every((path): path is string => typeof path === 'string')) return
  return signature([...new Set(paths)].sort())
}

// 文件修改的首报不一定有 rawInput。只比较 diff 输入，不比较标题、输出和未知字段。
function editsOf(note: Note) {
  if (!Array.isArray(note.content)) return
  const edits = new Set<string>()
  for (const part of note.content as unknown[]) {
    if (!isRecord(part) || part.type !== 'diff') continue
    const { path, oldText, newText, _meta } = part
    if (typeof path !== 'string' || !path || typeof newText !== 'string') return
    if (oldText != null && typeof oldText !== 'string') return
    const kind = isRecord(_meta) ? _meta.kind : undefined
    const edit = signature([
      path,
      oldText,
      newText,
      kind === 'add' || kind === 'delete' ? kind : 'update',
    ])
    if (!edit) return
    edits.add(edit)
  }
  if (edits.size) return signature([...edits].sort())
}

// 结束通知中的位置、目录和输出可能只是片段。与新开始只比较两边都有的
// 命令或 MCP 输入，不拿缺少的辅助字段证明重试。
function comparableInput(note: Note) {
  const input = note.rawInput
  if (!isRecord(input)) return
  const { server, tool, arguments: args, command } = input
  if (typeof server === 'string' && server && typeof tool === 'string' && tool)
    return isRecord(args) ? signature(['mcp', server, tool, args]) : undefined
  if (
    (typeof command === 'string' && command) ||
    (Array.isArray(command) && command.length && command.every((part) => typeof part === 'string'))
  )
    return signature(['command', command])
}

export function evidence(id: string, note: Note) {
  const op = operation(note)
  const places = locations(note)
  const start = note.sessionUpdate === 'tool_call'
  const file = op.action === 'read_file' || op.action === 'change_file'
  const input = start
    ? signature(file && places ? [note.rawInput, places] : note.rawInput)
    : undefined
  const edits = start && op.action === 'change_file' ? editsOf(note) : undefined
  return { id, op, places, start, input, edits }
}

const pending = (status: ToolStatus) => status === 'pending' || status === 'running'
const known = (status: ToolStatus) => !pending(status) && status !== 'unknown'
function advanced(before: ToolStatus, next: ToolStatus | undefined) {
  if (!next || known(before) || (next === 'pending' && before !== 'pending')) return before
  if (before === 'unknown' && pending(next)) return before
  return next
}

function conflict(ref: ToolRef): ToolRef {
  return ref.state === 'conflict'
    ? ref
    : { ...ref, state: 'conflict', bindingVersion: ref.bindingVersion + 1 }
}

function changed(entry: Entry, summary: ToolSummary, ref: ToolRef): ToolActivity[] {
  if (isDeepStrictEqual(entry.row.summary, summary) && isDeepStrictEqual(entry.row.ref, ref))
    return []
  entry.row = { ...entry.row, first: false, summary, ref }
  return [entry.row]
}

/** 一个 ACP 会话各阶段共用。先判断身份，再决定是否应该截断文字、替换审批输入或生成变化。 */
export class RetiredIds {
  private bits?: Uint8Array
  has(id: string) {
    const bits = this.bits
    return !!bits && slots(id).every(({ index, mask }) => !!(bits[index]! & mask))
  }
  add(id: string) {
    const bits = (this.bits ??= new Uint8Array(FILTER_BYTES))
    for (const { index, mask } of slots(id)) bits[index] = bits[index]! | mask
  }
}
export class ToolTracker {
  private readonly current = new Map<string, Entry>()
  private readonly reserved = new Map<string, { key: string; family: Family }>()
  private readonly blocked = new Set<string>()
  private readonly restored = new Map<string, ToolActivity>()
  private readonly recent = new Map<
    string,
    { row: ToolActivity; until: number; exit: ExitContext | undefined }
  >()
  private readonly evicted = new RetiredIds()
  private readonly checks = new Set<Promise<void>>()

  constructor(
    private readonly root: string | undefined,
    private readonly emit: (row: ToolActivity) => void,
  ) {}

  private wasEvicted(id: string) {
    return this.evicted.has(id)
  }

  private rememberEvicted(id: string) {
    this.evicted.add(id)
  }

  /** 只借用已独立核实是本执行、本阶段、同一原生会话的行。 */
  restore(scope: ToolScope, rows: readonly ToolActivity[]) {
    if (!scope.replayed || !scope.threadId) return
    for (const row of rows) {
      const { ref } = row
      if (
        row.executionId !== scope.executionId ||
        ref.scopeId !== scope.scopeId ||
        ref.threadId !== scope.threadId ||
        !ref.itemId
      )
        continue
      if (ref.state === 'conflict' || this.restored.has(ref.itemId)) this.blocked.add(ref.itemId)
      else this.restored.set(ref.itemId, row)
    }
  }

  matchesApproval(tool: Note) {
    const id = tool.toolCallId
    if (typeof id !== 'string') return false
    const previous = this.current.get(id) ?? this.reserved.get(id)
    return !previous || compatible(previous.family, family(tool))
  }

  reserve(tool: Note) {
    const id = tool.toolCallId
    if (!toolIdentifier(id) || systemEvent(id, tool) || this.blocked.has(id)) return
    const entry = this.current.get(id)
    if (entry)
      return entry.finished || entry.row.ref.state === 'conflict' ? undefined : entry.row.callKey
    const reserved = this.reserved.get(id)
    const key = reserved?.key ?? randomUUID()
    const previous = reserved?.family
    this.reserved.set(id, {
      key,
      family: !previous || previous === 'execute' ? (family(tool) ?? previous) : previous,
    })
    return key
  }

  /** 取消回合本身不足以判定哪项被取消。仅登记唯一活动命令，仍要等本终端的取消退出。 */
  cancelling() {
    const running = [...this.current.values()].filter(
      (e) => !e.finished && e.row.summary.status === 'running',
    )
    const only = running[0]
    if (running.length === 1 && only?.row.ref.itemType === 'commandExecution')
      only.cancelling = true
  }

  observe(scope: ToolScope, note: Note): Observation {
    const id = note.toolCallId
    const events: ToolActivity[] = []
    if (typeof id !== 'string' || !id) return { events }
    if (systemEvent(id, note)) this.blocked.add(id)
    if (this.blocked.has(id)) return { events }
    const observed = evidence(id, note)
    const { start, places, input, edits, op } = observed
    let entry = this.current.get(id)
    if (!entry && !start && !scope.replayed) {
      if (!toolIdentifier(id)) return { events }
      if (this.recent.has(id)) return { events: this.reserved.has(id) ? [] : this.late(note) }
      if (this.wasEvicted(id)) return { events }
    }
    if (!entry && !start && !this.restored.has(id) && !independentEnd(id, note, op))
      return { events }

    let colliding = false
    if (entry && start && (entry.started || entry.finished)) {
      const currentInput = entry.started ? input : comparableInput(note)
      const different =
        (!!currentInput && !!entry.input && currentInput !== entry.input) ||
        (!!edits && !!entry.edits && edits !== entry.edits)
      if (entry.finished || different) {
        events.push(...changed(entry, entry.row.summary, conflict(entry.row.ref)))
        const ended = entry.started ? entry.finished : known(entry.row.summary.status)
        if (ended && different && !scope.replayed) {
          colliding = true
          entry = undefined
        } else {
          entry.ambiguous = true
          return { events, approval: 'drop', uncertain: true }
        }
      }
    }

    if (!entry) {
      if (!start) observed.input = comparableInput(note)
      entry = this.create(scope, note, observed, colliding)
      this.merge(entry, note, statusOf(id, note, entry.row.ref.itemType, false, entry.exit), op)
      events.push({ ...entry.row, first: true })
    } else {
      if (entry.ambiguous) return { events }
      if (start && !entry.started) entry.started = true
      if (
        !entry.finished &&
        entry.target &&
        Array.isArray(note.locations) &&
        note.locations.length &&
        (!places || places !== entry.locations)
      ) {
        delete entry.target
      }
      entry.exit = exitContext(note, entry.exit, known(entry.row.summary.status))
      const reported = statusOf(
        id,
        note,
        entry.row.ref.itemType ?? op.itemType,
        !!entry.cancelling,
        entry.exit,
      )
      events.push(...this.merge(entry, note, reported, op))
      if (entry.ambiguous) return { events, approval: 'drop', uncertain: true }
    }
    return { events, approval: entry.finished || entry.ambiguous ? 'drop' : 'keep' }
  }

  private create(
    scope: ToolScope,
    note: Note,
    observed: ReturnType<typeof evidence>,
    colliding: boolean,
  ) {
    const { id, op, places, input, start, edits } = observed
    const restored = this.restored.get(id)
    const { threadId, executionId, scopeId } = scope
    const usable = toolIdentifier(id) && (threadId === undefined || toolIdentifier(threadId))
    const ref: ToolRef = restored?.ref ?? {
      driver: 'codex',
      format: 1,
      scopeId,
      bindingVersion: 1,
      state: colliding ? 'conflict' : usable ? 'pending' : 'unavailable',
      ...(usable && { itemId: id }),
      ...(usable && threadId && { threadId }),
      ...(op.itemType && { itemType: op.itemType }),
    }
    const summary: ToolSummary = restored?.summary ?? {
      ...initialAction(note, op.action),
      status: 'pending',
      runtime: 'unknown',
      history: 'unknown',
    }
    // 只在实时首报提取。恢复时沿用原行的预览，即使原行没有也不从历史补写。
    if (start && !restored && !scope.replayed) {
      const preview = initialPreview(note, summary)
      if (preview) summary.preview = preview
    }
    const actual = ref.itemType ?? family(note, op)
    const reserved = this.reserved.get(id)
    const key = reserved && compatible(reserved.family, actual) ? reserved.key : undefined
    const callKey = restored?.callKey ?? key ?? randomUUID()
    this.reserved.delete(id)
    const previous = !scope.replayed && this.recent.get(id)
    const ambiguous =
      !scope.replayed &&
      (previous ? previous.row.summary.status === 'unknown' : this.wasEvicted(id))
    const entry: Entry = {
      row: {
        type: 'activity',
        first: true,
        executionId,
        callKey,
        summary,
        ref: ambiguous ? conflict(ref) : ref,
        ...(scope.replayed && { replayed: true }),
      },
      family: actual,
      exit: exitContext(note),
      started: start,
      finished: false,
      ...(input && { input }),
      ...(edits && { edits }),
      ...(places && { locations: places }),
      ...(ambiguous && { ambiguous: true }),
    }
    this.current.set(id, entry)
    if (!restored) this.watchTarget(scope, id, entry, note)
    return entry
  }

  private merge(
    entry: Entry,
    note: Note,
    reported: ToolStatus | undefined,
    op: ReturnType<typeof operation>,
  ) {
    const { summary, ref } = entry.row
    if (entry.ambiguous) return []
    if (
      (ref.itemType === 'commandExecution' && entry.exit?.conflict) ||
      (ref.itemType && op.itemType && ref.itemType !== op.itemType)
    ) {
      entry.ambiguous = true
      return changed(entry, summary, conflict(ref))
    }
    const nextRef = ref.itemType || !op.itemType ? ref : { ...ref, itemType: op.itemType }
    entry.family = nextRef.itemType ?? entry.family ?? family(note, op)
    const action = summary.action === 'other' ? op.action : summary.action
    const status = advanced(summary.status, reported)
    const inconsistent =
      known(summary.status) &&
      reported !== undefined &&
      known(reported) &&
      reported !== summary.status
    if (known(status) || note.status === 'failed' || note.status === 'completed')
      entry.finished = true
    const target = entry.finished && entry.target
    const next = { ...summary, action, status, ...target }
    if (summary.action !== action) delete next.hint
    return changed(entry, next, inconsistent ? conflict(nextRef) : nextRef)
  }

  /** 无关会话和回合的通知在 ACP 入口过滤。这里只认已登记且仍唯一的那一行。 */
  late(note: Note): ToolActivity[] {
    const id = note.toolCallId
    if (typeof id !== 'string' || note.sessionUpdate !== 'tool_call_update') return []
    // 回合应答已到、还在等目标核实，仍可为现有行补结果。
    const current = this.current.get(id)
    if (current) {
      current.exit = exitContext(note, current.exit, known(current.row.summary.status))
      const status = statusOf(
        id,
        note,
        current.row.ref.itemType,
        !!current.cancelling,
        current.exit,
      )
      if ((!status || !known(status)) && !current.exit?.conflict) return []
      const changes = this.merge(current, note, status, operation(note))
      return current.ambiguous ? changes.map((row) => ({ ...row, countUncertain: true })) : changes
    }
    const earlier = this.recent.get(id)
    if (!earlier || earlier.until < performance.now()) return []
    const { row } = earlier
    if (row.ref.state === 'conflict') return []
    const { itemType } = operation(note)
    if (itemType && row.ref.itemType !== itemType) return []
    earlier.exit = exitContext(note, earlier.exit, known(earlier.row.summary.status))
    if (row.ref.itemType === 'commandExecution' && earlier.exit?.conflict) {
      earlier.row = {
        ...row,
        first: false,
        late: true,
        countUncertain: true,
        ref: conflict(row.ref),
      }
      return [earlier.row]
    }
    const status = statusOf(id, note, row.ref.itemType, false, earlier.exit)
    if (!status || !known(status) || status === row.summary.status) return []
    const change = known(row.summary.status)
      ? { ref: conflict(row.ref) }
      : { summary: { ...row.summary, status } }
    earlier.row = { ...row, first: false, late: true, ...change }
    return [earlier.row]
  }

  /** 首报立即占位，异步核实路径只能修正原行。重放不能借今天的文件系统补证。 */
  private watchTarget(scope: ToolScope, id: string, entry: Entry, note: Note) {
    const target = targetOf(note, entry.row.summary.action)
    if (!target) return
    entry.target = { fileCount: target.fileCount }
    if (scope.replayed || !target.file || !this.root) return
    const check = projectPath(this.root, target.file)
      .then((path) => {
        if (!path || this.current.get(id) !== entry || entry.ambiguous || !entry.target) return
        entry.target = { path }
        if (!entry.finished) return
        const summary = { ...entry.row.summary, path }
        delete summary.fileCount
        for (const event of changed(entry, summary, entry.row.ref)) this.emit(event)
      })
      .finally(() => this.checks.delete(check))
    this.checks.add(check)
  }

  async targetsChecked() {
    if (!this.checks.size) return
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 2000)
    })
    try {
      await Promise.race([Promise.all(this.checks), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  remember(row: ToolActivity) {
    const id = row.ref.itemId
    if (!id) return
    for (const entry of [this.current.get(id), this.recent.get(id)]) {
      if (
        !entry ||
        entry.row.callKey !== row.callKey ||
        entry.row.ref.bindingVersion > row.ref.bindingVersion
      )
        continue
      entry.row = {
        ...entry.row,
        ref: row.ref,
        summary: {
          ...entry.row.summary,
          runtime: row.summary.runtime,
          history: row.summary.history,
        },
      }
    }
  }
  finish(): ToolActivity[] {
    const events: ToolActivity[] = []
    for (const [id, entry] of this.current) {
      const { summary, ref } = entry.row
      if (pending(summary.status))
        events.push(...changed(entry, { ...summary, status: 'unknown', ...entry.target }, ref))
      if (!entry.row.replayed && ref.itemId) {
        this.recent.delete(id)
        this.recent.set(id, {
          row: entry.row,
          exit: entry.exit,
          until: performance.now() + RECENT_MS,
        })
        if (this.recent.size > RECENT_LIMIT) {
          const oldest = this.recent.keys().next().value!
          this.recent.delete(oldest)
          this.rememberEvicted(oldest)
        }
      }
    }
    this.current.clear()
    this.reserved.clear()
    this.blocked.clear()
    this.restored.clear()
    this.checks.clear()
    return events
  }
}
