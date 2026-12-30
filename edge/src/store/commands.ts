// 收到的指令和它们的结果，一条指令一个文件。用来保证同一条指令不执行两遍
import { isDeepStrictEqual } from 'node:util'
import { EdgeError } from '../errors.js'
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
type Entry = State & { turnId?: string; optionOrder?: number }

export interface CommandStore {
  /** 第一次见到这条指令返回 true。已经记过的不改动，返回 false */
  begin(commandId: string, turnId?: string): Promise<boolean>
  /** 改好选项就记下次序，随结果一起写盘。写不成的也要能对账，重试不重新排 */
  noteOptionChange(commandId: string): void
  readonly optionOrder: ReadonlyMap<string, number>
  finish(commandId: string, result: StoredResult): Promise<void>
  turnOf(commandId: string): string | undefined
  get(commandId: string): State | undefined
  /** 打开时还是“正在执行”、到现在也没有结果的 */
  interrupted(): { commandId: string; turnId?: string }[]
  unacked(): { commandId: string; result: StoredResult }[]
  /** 中心确认的结果可能只在内存里，本机还只有开始执行的记录 */
  ack(commandId: string, resultInMemory?: boolean): Promise<void>
  readonly damaged: string[]
}

export function parseEntry(commandId: string, value: unknown): Entry | undefined {
  const file = (value ?? {}) as Record<string, unknown>
  const { version, state, turnId, result, optionOrder } = file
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
  const entry: Entry = { state, result: result as StoredResult, ...turn }
  // 旧文件没有次序，仍然可以读出结果
  if (optionOrder !== undefined) {
    if (typeof optionOrder !== 'number' || !Number.isSafeInteger(optionOrder) || optionOrder <= 0) {
      return undefined
    }
    entry.optionOrder = optionOrder
  }
  return entry
}

export async function openCommandStore(dir: string): Promise<CommandStore> {
  // 坏文件的原名留到 finish 原子替换它。结果写不成就又重启，也不会把它当成新指令
  const { entries, damaged } = await guard(WHAT, () => openJsonDir(dir, parseEntry, 'keep'))
  const leftRunning = [...entries].filter(([, e]) => e.state === 'running').map(([id]) => id)
  const queue = keyedQueue()
  const pathOf = (commandId: string) => join(dir, `${commandId}.json`)
  const optionOrder = new Map<string, number>()
  // 改名完成后目录同步失败，原结果仍有可能已经生效，重试不能换值。
  const saving = new Map<string, StoredResult>()
  let lastOrder = 0
  for (const [id, entry] of entries) {
    if (entry.optionOrder === undefined) continue
    optionOrder.set(id, entry.optionOrder)
    lastOrder = Math.max(lastOrder, entry.optionOrder)
  }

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
    optionOrder,

    noteOptionChange(commandId) {
      checkId(commandId)
      if (!optionOrder.has(commandId)) optionOrder.set(commandId, ++lastOrder)
    },

    async begin(commandId, turnId) {
      checkId(commandId)
      const turn = turnId === undefined ? {} : { turnId }
      const content = encode(commandId, { state: 'running', ...turn })
      return queue(commandId, async () => {
        if (entries.has(commandId) || damaged.includes(commandId)) return false
        await save(commandId, content)
        return true
      })
    },

    async finish(commandId, result) {
      checkId(commandId)
      const order = optionOrder.get(commandId)
      const content = encode(commandId, {
        state: 'done',
        result,
        ...(order && { optionOrder: order }),
      })
      return queue(commandId, async () => {
        const current = entries.get(commandId)
        const intended = parseEntry(commandId, JSON.parse(content))!
        const existing = current?.state === 'done' ? current.result : saving.get(commandId)
        if (
          intended.state !== 'done' ||
          (existing && !isDeepStrictEqual(existing, intended.result))
        )
          throw new EdgeError(
            'storage_error',
            'a different command result has already been recorded',
          )
        if (current?.state === 'done') return
        saving.set(commandId, intended.result)
        await save(
          commandId,
          current?.turnId ? encode(commandId, { ...intended, turnId: current.turnId }) : content,
        )
        saving.delete(commandId)
      })
    },
    turnOf: (commandId) => entries.get(commandId)?.turnId,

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

    async ack(commandId, resultInMemory) {
      checkId(commandId)
      return queue(commandId, async () => {
        if (!resultInMemory && entries.get(commandId)?.state !== 'done') return
        await guard(WHAT, () => removeFile(pathOf(commandId)))
        saving.delete(commandId)
        entries.delete(commandId)
        optionOrder.delete(commandId)
      })
    },
  }
}
