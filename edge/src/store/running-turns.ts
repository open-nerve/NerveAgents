// 进行中回合的标记，一个会话一个文件。程序中途退出后，恢复步骤靠它知道哪些回合没有结尾
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { AgentKind, ChosenOptions } from '@nerveagents/protocol'
import {
  checkId,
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

export interface TurnMark {
  turnId: string
  agent: AgentKind
  cwd: string
  nativeSessionId: string
  options: ChosenOptions
  lastSeq: number
  /** 这个回合的消息。恢复时用它在重放里找到这个回合，消息本身不存 */
  promptHash: string
}

export type RunningTurn = TurnMark & {
  sessionId: string
  nativeIds: string[]
  pendingApprovals: string[]
}

export interface RunningTurns {
  mark(sessionId: string, turn: TurnMark): Promise<void>
  /** 这个和下面两个：会话没有标记时什么也不做 */
  addNativeId(sessionId: string, nativeId: string): Promise<void>
  addApproval(sessionId: string, approvalId: string): Promise<void>
  resolveApproval(sessionId: string, approvalId: string): Promise<void>
  clear(sessionId: string): Promise<void>
  all(): RunningTurn[]
  readonly damaged: string[]
}

/** 消息文字的 SHA-256，十六进制。写标记和恢复时在重放里找，都用它 */
export const hashPrompt = (text: string) => createHash('sha256').update(text).digest('hex')

const HASH = /^[0-9a-f]{64}$/
const OPTION_KEYS = ['model', 'effort', 'mode']
const isString = (value: unknown) => typeof value === 'string'
const isOptions = (value: unknown) =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.entries(value).every(([key, chosen]) => OPTION_KEYS.includes(key) && isString(chosen))
const isStrings = (value: unknown) => Array.isArray(value) && value.every(isString)

function parseTurn(sessionId: string, value: unknown): RunningTurn | undefined {
  const file = (value ?? {}) as Record<string, unknown>
  const { version, turnId, agent, cwd, nativeSessionId, options, lastSeq, promptHash } = file
  const { nativeIds, pendingApprovals } = file
  const valid =
    version === FORMAT_VERSION &&
    [turnId, cwd, nativeSessionId].every(isString) &&
    agent === 'codex' &&
    isOptions(options) &&
    Number.isSafeInteger(lastSeq) &&
    (lastSeq as number) >= 0 &&
    typeof promptHash === 'string' &&
    HASH.test(promptHash) &&
    isStrings(nativeIds) &&
    isStrings(pendingApprovals)
  if (!valid) return undefined
  const turn = { turnId, agent, cwd, nativeSessionId, options, lastSeq, promptHash }
  return { sessionId, ...turn, nativeIds, pendingApprovals } as RunningTurn
}

export async function openRunningTurns(dir: string): Promise<RunningTurns> {
  const { entries, damaged } = await guard(WHAT, () => openJsonDir(dir, parseTurn))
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
  async function change(
    sessionId: string,
    field: 'nativeIds' | 'pendingApprovals',
    edit: (list: string[]) => string[],
  ): Promise<void> {
    checkId(sessionId)
    return queue(sessionId, async () => {
      const turn = entries.get(sessionId)
      if (!turn) return
      const list = edit(turn[field])
      if (list !== turn[field]) await save({ ...turn, [field]: list })
    })
  }

  const add = (value: string) => (list: string[]) =>
    list.includes(value) ? list : [...list, value]

  return {
    damaged,

    async mark(sessionId, turn) {
      checkId(sessionId)
      const copy = JSON.parse(toJson(WHAT, turn)) as TurnMark
      return queue(sessionId, () =>
        save({ ...copy, sessionId, nativeIds: [], pendingApprovals: [] }),
      )
    },

    addNativeId: (sessionId, nativeId) => change(sessionId, 'nativeIds', add(nativeId)),
    addApproval: (sessionId, approvalId) => change(sessionId, 'pendingApprovals', add(approvalId)),
    resolveApproval: (sessionId, approvalId) =>
      change(sessionId, 'pendingApprovals', (list) =>
        list.includes(approvalId) ? list.filter((id) => id !== approvalId) : list,
      ),

    async clear(sessionId) {
      checkId(sessionId)
      return queue(sessionId, async () => {
        await guard(WHAT, () => removeFile(pathOf(sessionId)))
        entries.delete(sessionId)
      })
    },

    all: () => structuredClone([...entries.values()]),
  }
}
