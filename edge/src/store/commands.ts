// 收到的指令和它们的结果，一条指令一个文件。用来保证同一条指令不执行两遍
import { join } from 'node:path'
import type { CommandResult } from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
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
const WHAT = 'command file'

/** `command_result` 消息里除了 `type` 和指令编号之外的部分 */
export type StoredResult = Omit<CommandResult, 'type' | 'commandId'>

type State = { state: 'running' } | { state: 'done'; result: StoredResult }
type Entry = State & { turnId?: string }

export interface CommandStore {
  /** 第一次见到这条指令返回 true。已经记过的不改动，返回 false */
  begin(commandId: string, turnId?: string): Promise<boolean>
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

  /** 定格要写的内容，并用读的时候那套规则检查 */
  function encode(commandId: string, entry: Entry): string {
    const content = toJson(WHAT, { version: FORMAT_VERSION, ...entry })
    if (!parseEntry(commandId, JSON.parse(content))) throw invalidData(WHAT)
    return content
  }

  async function save(commandId: string, content: string): Promise<void> {
    await guard(WHAT, () => writeWhole(pathOf(commandId), content))
    entries.set(commandId, parseEntry(commandId, JSON.parse(content))!)
  }

  return {
    damaged,

    async begin(commandId, turnId) {
      checkId(commandId)
      const turn = turnId === undefined ? {} : { turnId }
      const content = encode(commandId, { state: 'running', ...turn })
      return queue(commandId, async () => {
        if (entries.has(commandId)) return false
        await save(commandId, content)
        return true
      })
    },

    async finish(commandId, result) {
      checkId(commandId)
      const content = encode(commandId, { state: 'done', result })
      return queue(commandId, () => save(commandId, content))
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
