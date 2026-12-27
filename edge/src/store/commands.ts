// 收到的指令和它们的结果，一条指令一个文件。用来保证同一条指令不执行两遍
import { join } from 'node:path'
import type { CommandResult } from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { checkId, guard, keyedQueue, openJsonDir, removeFile, writeWhole } from './files.js'

const FORMAT_VERSION = 1
const WHAT = 'command file'

/** `command_result` 消息里除了 `type` 和指令编号之外的部分 */
export type StoredResult = Omit<CommandResult, 'type' | 'commandId'>

type State = { state: 'running' } | { state: 'done'; result: StoredResult }
type Entry = State & { turnId?: string }

export interface CommandStore {
  /** 已经记过的指令不改动 */
  begin(commandId: string, turnId?: string): Promise<void>
  finish(commandId: string, result: StoredResult): Promise<void>
  get(commandId: string): State | undefined
  /** 打开时还是“正在执行”、到现在也没有结果的 */
  interrupted(): { commandId: string; turnId?: string }[]
  unacked(): { commandId: string; result: StoredResult }[]
  ack(commandId: string): Promise<void>
  readonly damaged: string[]
}

function parseEntry(commandId: string, value: unknown): Entry | undefined {
  const file = (value ?? {}) as Record<string, unknown>
  const { version, state, turnId, result } = file
  if (version !== FORMAT_VERSION) return undefined
  if (turnId !== undefined && typeof turnId !== 'string') return undefined
  const turn = turnId === undefined ? {} : { turnId }
  if (state === 'running') return { state, ...turn }
  if (state !== 'done' || typeof result !== 'object' || result === null) return undefined
  try {
    // 结果要能原样发给中心
    parseEdgeToCenter(JSON.stringify({ ...result, type: 'command_result', commandId }))
  } catch {
    return undefined
  }
  return { state, result: result as StoredResult, ...turn }
}

export async function openCommandStore(dir: string): Promise<CommandStore> {
  const { entries, damaged } = await guard(WHAT, () => openJsonDir(dir, parseEntry))
  const leftRunning = [...entries].filter(([, e]) => e.state === 'running').map(([id]) => id)
  const queue = keyedQueue()
  const pathOf = (commandId: string) => join(dir, `${commandId}.json`)

  async function save(commandId: string, entry: Entry): Promise<void> {
    const content = JSON.stringify({ version: FORMAT_VERSION, ...entry })
    await guard(WHAT, () => writeWhole(pathOf(commandId), content))
    entries.set(commandId, JSON.parse(content) as Entry)
  }

  return {
    damaged,

    async begin(commandId, turnId) {
      checkId(commandId)
      return queue(commandId, async () => {
        if (entries.has(commandId)) return
        await save(commandId, { state: 'running', ...(turnId !== undefined && { turnId }) })
      })
    },

    async finish(commandId, result) {
      checkId(commandId)
      return queue(commandId, () => save(commandId, { state: 'done', result }))
    },

    get(commandId) {
      checkId(commandId)
      const entry = entries.get(commandId)
      if (!entry) return undefined
      return entry.state === 'done'
        ? { state: 'done', result: structuredClone(entry.result) }
        : { state: 'running' }
    },

    interrupted: () =>
      leftRunning.flatMap((commandId) => {
        const entry = entries.get(commandId)
        if (entry?.state !== 'running') return []
        const { turnId } = entry
        return [{ commandId, ...(turnId !== undefined && { turnId }) }]
      }),

    unacked: () =>
      [...entries].flatMap(([commandId, entry]) =>
        entry.state === 'done' ? [{ commandId, result: structuredClone(entry.result) }] : [],
      ),

    async ack(commandId) {
      checkId(commandId)
      return queue(commandId, async () => {
        if (entries.get(commandId)?.state !== 'done') return
        await guard(WHAT, () => removeFile(pathOf(commandId)))
        entries.delete(commandId)
      })
    },
  }
}
