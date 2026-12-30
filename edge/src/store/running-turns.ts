// 进行中回合的标记，一个会话一个文件。程序中途退出后，恢复步骤靠它知道哪些回合没有结尾
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { AgentKind, ChosenOptions } from '@nerveagents/protocol'
import { EdgeError } from '../errors.js'
import {
  checkId,
  isId,
  guard,
  invalidData,
  keyedQueue,
  openJsonDir,
  removeFile,
  toJson,
  writeWhole,
} from './files.js'

const FORMAT_VERSION = 1
const WHAT = 'running turn file'

export type Tracking = {
  commandId: string
  executionId: string
  delivery: 'prepared' | 'attempting' | 'delivered'
  /** 未指定表示确知全新会话，null 表示未能核实旧边界。 */
  before?: string | null
}

export interface TurnMark {
  tracking?: Tracking
  /** 首版导入的回合没有送达阶段，也不能补录工具。 */
  legacy?: true
  turnId: string
  agent: AgentKind
  cwd: string
  nativeSessionId: string
  options: ChosenOptions
  lastSeq: number
  /** 这个回合的消息。恢复时用它在重放里找到这个回合，消息本身不存 */
  promptHash: string
}

/** 一条消息，或者被隔开的一段。文字不存，长度和哈希够在重放里认出它来 */
export interface MarkedMessage {
  nativeId: string
  /** 和 `hash` 一样，按写进记录的文字算 */
  length: number
  hash: string
}

export type RunningTurn = TurnMark & {
  sessionId: string
  /** 按先后。写在记录之前，所以最后一条可能还没有记录 */
  nativeIds: MarkedMessage[]
  pendingApprovals: string[]
}

export interface RunningTurns {
  mark(sessionId: string, turn: TurnMark): Promise<void>
  advance(sessionId: string, turnId: string, delivery: 'attempting' | 'delivered'): Promise<void>
  /** 这个和下面两个：会话没有标记时什么也不做。`text` 是要写进记录的文字，编号已经有了就不改 */
  addNativeId(sessionId: string, nativeId: string, text: string): Promise<void>
  addApproval(sessionId: string, approvalId: string): Promise<void>
  resolveApproval(sessionId: string, approvalId: string): Promise<void>
  clear(sessionId: string, turnId?: string): Promise<void>
  /** 只给出本回合核对详情所需的身份，不复制其他会话、消息进度和审批。 */
  binding(
    sessionId: string,
    turnId: string,
  ):
    | (Pick<RunningTurn, 'agent' | 'cwd' | 'nativeSessionId'> & {
        tracking?: Pick<Tracking, 'executionId' | 'delivery'>
      })
    | undefined
  all(): RunningTurn[]
  readonly damaged: string[]
}

/** 文字的 SHA-256，十六进制。用户的和 agent 的消息都用它：写标记时，和恢复时在重放里找 */
export const hashPrompt = (text: string) => createHash('sha256').update(text).digest('hex')

const HASH = /^[0-9a-f]{64}$/
const OPTION_KEYS = ['model', 'effort', 'mode']
const isString = (value: unknown) => typeof value === 'string'
const isOptions = (value: unknown) =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.entries(value).every(([key, chosen]) => OPTION_KEYS.includes(key) && isString(chosen))
const isHash = (value: unknown) => typeof value === 'string' && HASH.test(value)
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0
const isStrings = (value: unknown) => Array.isArray(value) && value.every(isString)
const isMessages = (value: unknown) =>
  Array.isArray(value) &&
  value.every((message: unknown) => {
    const { nativeId, length, hash } = (message ?? {}) as Record<string, unknown>
    return isString(nativeId) && isCount(length) && isHash(hash)
  })

const conflict = () => new EdgeError('storage_error', 'the previous turn has not been settled')
const beforeId = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/
function validTracking(value: unknown): value is Tracking {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { commandId, executionId, delivery, before } = value as Tracking
  return (
    isId(commandId) &&
    isId(executionId) &&
    ['prepared', 'attempting', 'delivered'].includes(delivery) &&
    (before === undefined ||
      before === null ||
      (typeof before === 'string' && beforeId.test(before))) &&
    Object.keys(value).every((k) => ['commandId', 'executionId', 'delivery', 'before'].includes(k))
  )
}

export function parseTurn(sessionId: string, value: unknown): RunningTurn | undefined {
  const file = (value ?? {}) as Record<string, unknown>
  const { version, turnId, agent, cwd, nativeSessionId, options, lastSeq, promptHash } = file
  const { nativeIds, pendingApprovals, tracking } = file
  if (
    tracking !== undefined &&
    (!validTracking(tracking) ||
      file.legacy !== undefined ||
      !isId(turnId) ||
      !Object.keys(file).every((k) =>
        [
          'version',
          'tracking',
          'turnId',
          'agent',
          'cwd',
          'nativeSessionId',
          'options',
          'lastSeq',
          'promptHash',
          'nativeIds',
          'pendingApprovals',
        ].includes(k),
      ))
  )
    return
  const valid =
    version === FORMAT_VERSION &&
    (file.legacy === undefined || file.legacy === true) &&
    [turnId, cwd, nativeSessionId].every(isString) &&
    agent === 'codex' &&
    isOptions(options) &&
    isCount(lastSeq) &&
    isHash(promptHash) &&
    isMessages(nativeIds) &&
    isStrings(pendingApprovals)
  if (!valid) return undefined
  const turn = { turnId, agent, cwd, nativeSessionId, options, lastSeq, promptHash }
  return {
    sessionId,
    ...turn,
    nativeIds,
    pendingApprovals,
    ...(tracking && { tracking }),
    ...(file.legacy === true && { legacy: true }),
  } as RunningTurn
}

export async function openRunningTurns(dir: string): Promise<RunningTurns> {
  const { entries, damaged } = await guard(WHAT, () => openJsonDir(dir, parseTurn, 'block'))
  // 即使报错，也可能已经完成改名，只差目录同步。仅可按原回合清理。
  const unsynced = new Map<string, string>()
  const queue = keyedQueue()
  const pathOf = (sessionId: string) => join(dir, `${sessionId}.json`)

  async function save(turn: RunningTurn): Promise<void> {
    const { sessionId, ...rest } = turn
    const content = toJson(WHAT, { version: FORMAT_VERSION, ...rest })
    // 用读的时候那套规则：写得进却读不回来的标记，重启后就没了
    const saved = parseTurn(sessionId, JSON.parse(content))
    if (!saved) throw invalidData(WHAT)
    await guard(WHAT, () => writeWhole(pathOf(sessionId), content))
    entries.set(sessionId, saved)
  }

  /** 改一个列表。没有变化就不写盘 */
  async function change<K extends 'nativeIds' | 'pendingApprovals'>(
    sessionId: string,
    field: K,
    edit: (list: RunningTurn[K]) => RunningTurn[K],
  ): Promise<void> {
    checkId(sessionId)
    return queue(sessionId, async () => {
      const turn = entries.get(sessionId)
      if (!turn) return
      const list = edit(turn[field])
      if (list !== turn[field]) await save({ ...turn, [field]: list })
    })
  }

  return {
    damaged,

    async mark(sessionId, turn) {
      checkId(sessionId)
      const copy = JSON.parse(toJson(WHAT, turn)) as TurnMark
      return queue(sessionId, async () => {
        const old = entries.get(sessionId)
        if (
          old?.tracking ||
          old?.legacy ||
          (old && copy.tracking) ||
          damaged.includes(sessionId) ||
          unsynced.has(sessionId)
        )
          throw conflict()
        if (copy.tracking && copy.tracking.delivery !== 'prepared') throw invalidData(WHAT)
        try {
          await save({ ...copy, sessionId, nativeIds: [], pendingApprovals: [] })
        } catch (error) {
          if (copy.tracking && error instanceof EdgeError && error.code === 'storage_error')
            unsynced.set(sessionId, copy.turnId)
          throw error
        }
      })
    },
    async advance(sessionId, turnId, delivery) {
      checkId(sessionId)
      return queue(sessionId, async () => {
        const turn = entries.get(sessionId)
        if (!turn?.tracking || turn.turnId !== turnId) throw conflict()
        if (delivery === turn.tracking.delivery) return
        const expected = delivery === 'attempting' ? 'prepared' : 'attempting'
        if (turn.tracking.delivery !== expected) throw conflict()
        await save({ ...turn, tracking: { ...turn.tracking, delivery } })
      })
    },

    addNativeId: (sessionId, nativeId, text) =>
      change(sessionId, 'nativeIds', (list) =>
        list.some((message) => message.nativeId === nativeId)
          ? list
          : [...list, { nativeId, length: text.length, hash: hashPrompt(text) }],
      ),
    addApproval: (sessionId, approvalId) =>
      change(sessionId, 'pendingApprovals', (list) =>
        list.includes(approvalId) ? list : [...list, approvalId],
      ),
    resolveApproval: (sessionId, approvalId) =>
      change(sessionId, 'pendingApprovals', (list) =>
        list.includes(approvalId) ? list.filter((id) => id !== approvalId) : list,
      ),

    async clear(sessionId, turnId) {
      checkId(sessionId)
      return queue(sessionId, async () => {
        // 恢复时没写进磁盘的结果，现在才写好。下一回合可能已经开始
        if (
          turnId !== undefined &&
          (unsynced.get(sessionId) ?? entries.get(sessionId)?.turnId) !== turnId
        )
          return
        await guard(WHAT, () => removeFile(pathOf(sessionId)))
        unsynced.delete(sessionId)
        entries.delete(sessionId)
      })
    },

    binding(sessionId, turnId) {
      if (unsynced.has(sessionId) || damaged.includes(sessionId)) throw conflict()
      const current = entries.get(sessionId)
      if (!current || current.turnId !== turnId) return
      const { agent, cwd, nativeSessionId, tracking } = current
      return {
        agent,
        cwd,
        nativeSessionId,
        ...(tracking && {
          tracking: { executionId: tracking.executionId, delivery: tracking.delivery },
        }),
      }
    },
    all: () => structuredClone([...entries.values()]),
  }
}
