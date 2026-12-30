// 首版导入只读检查。普通 openSpool/openJsonDir 会修复、改权和删除临时文件，不能用于校验来源。
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { isDurableRecord } from '@nerveagents/protocol/validate'
import { EdgeError } from '../errors.js'
import { parseEntry } from './commands.js'
import { guard, isId, parseJson, syncDir } from './files.js'
import { parseTurn } from './running-turns.js'

export const stores = ['commands', 'spool', 'turns'] as const

export function requireSafe(condition: unknown): asserts condition {
  if (!condition)
    throw new EdgeError(
      'storage_error',
      'Cannot verify the machine data. Keep both directories and the generation record. Check their ownership, permissions and contents before restarting.',
    )
}

function privateEntry(info: BigIntStats) {
  requireSafe(
    info.uid === BigInt(process.getuid!()) &&
      (info.mode & 0o7777n) === (info.isDirectory() ? 0o700n : 0o600n),
  )
}

export async function directoryId(path: string) {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory()) throw Object.assign(new Error(), { code: 'ENOTDIR', path })
  privateEntry(info)
  return [info.dev, info.ino].join(':')
}

export async function privateFile(path: string, signal: AbortSignal, limit = 64 * 1024 * 1024) {
  signal.throwIfAborted()
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat({ bigint: true })
    privateEntry(info)
    requireSafe(info.isFile() && info.nlink === 1n && info.size <= BigInt(limit))
    const data = await handle.readFile({ signal })
    requireSafe(info.size === BigInt(data.length))
    return { data, identity: [info.dev, info.ino, info.mode, info.mtimeNs].join(':') }
  } finally {
    await handle.close()
  }
}

function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  requireSafe(
    !!value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).every((key) => allowed.includes(key)),
  )
}

async function queue(text: string, signal: AbortSignal) {
  requireSafe(text.endsWith('\n'))
  const [first = '', ...lines] = text.slice(0, -1).split('\n')
  const header = parseJson(first)
  fields(header, ['version', 'next', 'lastEnd'])
  requireSafe(
    header.version === 1 &&
      Number.isSafeInteger(header.next) &&
      Number(header.next) > 0 &&
      (header.lastEnd === undefined || isId(header.lastEnd)),
  )
  // next 可能是上次重写时的旧值，实际队列按原序保存，不能把跳号视为确认。
  const cards = new Map<string, { turnId: string; options: string[] }>()
  const resolved = new Set<string>()
  let previous = 0
  for (const [i, line] of lines.entries()) {
    if (i % 128 === 0 || line.length > 65536) await setImmediate(undefined, { signal })
    const record = parseJson(line)
    requireSafe(
      isDurableRecord(record) &&
        Number.isSafeInteger(record.seq) &&
        record.seq > previous &&
        record.seq < Number.MAX_SAFE_INTEGER,
    )
    requireSafe(
      ['agent_message', 'approval_requested', 'approval_resolved', 'notice', 'turn_end'].includes(
        record.kind,
      ) &&
        !('eventId' in record) &&
        !('callKey' in record),
    )
    if (record.kind === 'approval_requested') {
      const { approvalId, options } = record.body
      requireSafe(!cards.has(approvalId) && !resolved.has(approvalId))
      cards.set(approvalId, {
        turnId: record.turnId,
        options: options.map(({ optionId }) => optionId),
      })
    } else if (record.kind === 'approval_resolved') {
      const { approvalId, outcome, optionId } = record.body
      const card = cards.get(approvalId)
      // 卡片可以先于答复得到确认，只在两者同时待发时检查关联。
      requireSafe(!resolved.has(approvalId))
      if (card) {
        requireSafe(card.turnId === record.turnId)
        if (outcome === 'answered')
          requireSafe(optionId !== undefined && card.options.includes(optionId))
      }
      resolved.add(approvalId)
    }
    previous = record.seq
  }
  return { count: lines.length, next: Math.max(Number(header.next), previous + 1) }
}

function command(id: string, text: string, running: Set<string>) {
  const value = parseJson(text)
  fields(value, ['version', 'turnId', 'state', 'optionOrder', 'result'])
  const entry = parseEntry(id, value)
  requireSafe(entry && (entry.turnId === undefined || isId(entry.turnId)))
  if (entry.state === 'running') {
    requireSafe(value.result === undefined && value.optionOrder === undefined)
    if (entry.turnId !== undefined) {
      requireSafe(!running.has(entry.turnId))
      running.add(entry.turnId)
    }
  } else {
    fields(value.result, ['ok', 'result', 'error'])
    requireSafe(value.result.ok ? value.result.error === undefined : !!value.result.error)
  }
}

function importedMark(id: string, text: string, sessions: Map<string, number>, turns: Set<string>) {
  const value = parseJson(text)
  fields(value, [
    'version',
    'turnId',
    'agent',
    'cwd',
    'nativeSessionId',
    'options',
    'lastSeq',
    'promptHash',
    'nativeIds',
    'pendingApprovals',
  ])
  const turn = parseTurn(id, value)
  requireSafe(
    turn && isId(turn.turnId) && turn.nativeSessionId && !turn.nativeSessionId.includes('\0'),
  )
  const { nativeIds, pendingApprovals } = turn
  // 标记先于记录落盘。末条可能尚未入队，也可能文件尾已经丢失，无法区分时不能把它的编号分给恢复记录。
  const marked = nativeIds.length + pendingApprovals.length
  if (marked && (sessions.get(id) ?? 0) <= turn.lastSeq + marked)
    throw new EdgeError(
      'storage_error',
      'The previous queue cannot verify the next sequence number for a marked turn. Keep the original queue and turn marker. Check the last stored and acknowledged records before upgrading.',
    )
  requireSafe(!turns.has(turn.turnId))
  turns.add(turn.turnId)
  requireSafe(
    pendingApprovals.every(isId) && new Set(pendingApprovals).size === pendingApprovals.length,
  )
  for (const item of nativeIds) fields(item, ['nativeId', 'length', 'hash'])
  requireSafe(new Set(nativeIds.map((item) => item.nativeId)).size === nativeIds.length)
  return Buffer.from(JSON.stringify({ ...value, legacy: true }))
}

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

/** 两份摘要分别用于复核受保护的旧根，和逐字节核对预期的新根。每次仅持有一个会话。 */
export async function inspectLegacy(
  root: string | undefined,
  signal: AbortSignal,
  destination?: string,
) {
  const source = createHash('sha256')
  const copy = createHash('sha256')
  let waitingRecords = 0
  const sessions = new Map<string, number>()
  const running = new Set<string>()
  const turns = new Set<string>()
  if (root) requireSafe(JSON.stringify((await readdir(root)).sort()) === JSON.stringify(stores))
  for (const name of stores) {
    signal.throwIfAborted()
    const from = root && join(root, name)
    const to = destination && join(destination, name)
    if (to) await mkdir(to, { mode: 0o700 })
    if (from) {
      source.update(await directoryId(from))
      for (const file of (await readdir(from)).sort()) {
        const [id, ext, ...more] = file.split('.')
        requireSafe(isId(id) && ext === (name === 'spool' ? 'jsonl' : 'json') && !more.length)
        const { data, identity } = await privateFile(join(from, file), signal)
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
        let target = data
        if (name === 'spool') {
          const { count, next } = await queue(text, signal)
          waitingRecords += count
          sessions.set(id, next)
        } else if (name === 'commands') command(id, text, running)
        else target = importedMark(id, text, sessions, turns)
        source.update(JSON.stringify([name, file, identity, digest(data)]))
        copy.update(JSON.stringify([name, file, digest(target)]))
        if (to)
          await writeFile(join(to, file), target, { signal, mode: 0o600, flag: 'wx', flush: true })
      }
    }
    if (to) await syncDir(to)
  }
  if (destination) await syncDir(destination)
  return { source: source.digest('hex'), copy: copy.digest('hex'), waitingRecords }
}

export async function inspectCopy(root: string, signal: AbortSignal) {
  const copy = createHash('sha256')
  requireSafe(JSON.stringify((await readdir(root)).sort()) === JSON.stringify(stores))
  for (const name of stores) {
    const path = join(root, name)
    await directoryId(path)
    for (const file of (await readdir(path)).sort()) {
      const { data } = await privateFile(join(path, file), signal)
      copy.update(JSON.stringify([name, file, digest(data)]))
    }
  }
  return copy.digest('hex')
}

// 生效后的文件内容已可变化，但不能让普通启动流程顺着链接去读写旧根。
// 等待状态统计当前各会话的实际待发量，不能返回第一次转换时的数量。
export async function inspectActive(directory: string, signal: AbortSignal) {
  let pending = 0
  for (const name of stores) {
    const dir = join(directory, name)
    for (const file of await readdir(dir)) {
      signal.throwIfAborted()
      const path = join(dir, file)
      await guard((name === 'commands' ? 'command' : name) + ' file', async () => {
        const info = await lstat(path, { bigint: true })
        if (info.isSymbolicLink()) throw Object.assign(new Error(), { code: 'ELOOP', path })
        requireSafe(info.isFile() && info.nlink === 1n)
        privateEntry(info)
        if (name === 'spool' && file.endsWith('.jsonl')) {
          const { data } = await privateFile(path, signal)
          let end = data.indexOf(10)
          while (end >= 0) {
            end = data.indexOf(10, end + 1)
            if (end >= 0) pending++
          }
        }
      })
    }
  }
  return pending
}
