// 进行中回合的标记，一个会话一个文件。程序中途退出后，恢复步骤靠它知道哪些回合没有结尾
import { join } from 'node:path'
import type { AgentKind, ChosenOptions } from '@nerveagents/protocol'
import { checkId, guard, keyedQueue, openJsonDir, removeFile, writeWhole } from './files.js'

const FORMAT_VERSION = 1
const WHAT = 'running turn file'

export interface TurnMark {
  turnId: string
  agent: AgentKind
  cwd: string
  nativeSessionId: string
  options: ChosenOptions
  lastSeq: number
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

const isString = (value: unknown) => typeof value === 'string'
const isStrings = (value: unknown) => Array.isArray(value) && value.every(isString)

function parseTurn(sessionId: string, value: unknown): RunningTurn | undefined {
  const file = (value ?? {}) as Record<string, unknown>
  const { version, turnId, agent, cwd, nativeSessionId, options, lastSeq } = file
  const { nativeIds, pendingApprovals } = file
  const valid =
    version === FORMAT_VERSION &&
    [turnId, cwd, nativeSessionId].every(isString) &&
    agent === 'codex' &&
    typeof options === 'object' &&
    options !== null &&
    Object.values(options).every(isString) &&
    Number.isSafeInteger(lastSeq) &&
    isStrings(nativeIds) &&
    isStrings(pendingApprovals)
  if (!valid) return undefined
  const turn = { turnId, agent, cwd, nativeSessionId, options, lastSeq }
  return { sessionId, ...turn, nativeIds, pendingApprovals } as RunningTurn
}

export async function openRunningTurns(dir: string): Promise<RunningTurns> {
  const { entries, damaged } = await guard(WHAT, () => openJsonDir(dir, parseTurn))
  const queue = keyedQueue()
  const pathOf = (sessionId: string) => join(dir, `${sessionId}.json`)

  async function save(turn: RunningTurn): Promise<void> {
    const { sessionId, ...rest } = turn
    const content = JSON.stringify({ version: FORMAT_VERSION, ...rest })
    await guard(WHAT, () => writeWhole(pathOf(sessionId), content))
    entries.set(sessionId, turn)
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
      const copy = structuredClone(turn)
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
