// 每个测试最后都核对的事，不管中间出过什么故障
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import type { Machine, Session, TimelineRecord } from '@nerveagents/protocol'
import { adaptersOf } from '../../edge/test/driver/helpers.js'
import { startedBy, stateDir } from '../../edge/test/edge-helpers.js'
import { patient, type Api } from './api.js'
import { hiddenValues, keepText } from './report.js'
import type { Stack } from './stack.js'

export async function checkAll(s: Stack): Promise<void> {
  await vi.waitFor(async () => expect(await unfinished(s)).toEqual([]), patient)
  await caughtUp(s)
  const texts = await checkTimelines(s)
  // 开着的适配器一个会话最多一个，检测和取选项的都用完就关
  const [sessions = 0] = await s.sql<number>('SELECT count(*) FROM session')
  await vi.waitFor(async () => {
    expect((await adaptersOf(s.agent)).length).toBeLessThanOrEqual(sessions)
  }, patient)
  await s.stopEdge()
  // 它退出的时候，它启动的都已经没了
  for (const home of s.homes) expect(await startedBy(home)).toEqual([])
  await s.end()
  // 停下来的时候也没有留下没收尾的
  expect(await unfinished(s)).toEqual([])
  expect(s.link.ends, 'a connection has ended by itself').toEqual(s.ends)
  expect(s.link.waiting(), 'the test has waited for a message in vain').toEqual([])
  checkLogs(s, texts)
}

/** 还没收尾的：中心的指令、回合和删除，边缘的暂存、指令和标记 */
async function unfinished(s: Stack): Promise<unknown[]> {
  const open = await s.sql(`
    SELECT json_build_array('command', kind, status) FROM command WHERE finished_at IS NULL
    UNION ALL SELECT json_build_array('turn', status) FROM turn WHERE ended_at IS NULL
    UNION ALL SELECT json_build_array('session to be closed') FROM session_tombstone
    UNION ALL SELECT json_build_array('removed session') FROM session WHERE removed_at IS NOT NULL`)
  const left: string[] = []
  for (const home of s.homes) {
    const root = stateDir({ ...s.config, home }, '..')
    expect(await readdir(root)).toEqual(expect.arrayContaining(['.complete', 'spool', 'v2']))
    for (const name of ['spool', 'commands', 'turns']) {
      const dir = stateDir({ ...s.config, home }, name)
      for (const file of await readdir(dir)) {
        // 已确认的恢复进度可以保留。事务必须没有尚未完成的追加或拒收处置。
        if (name === 'spool' && file.endsWith('.progress')) continue
        if (name === 'spool' && file.endsWith('.txn')) {
          const txn = JSON.parse(await readFile(join(dir, file), 'utf8')) as {
            state: { work?: unknown; ackedSeq: number; verifyThrough?: number }
          }
          if (txn.state.work || (txn.state.verifyThrough ?? 0) > txn.state.ackedSeq)
            left.push(join(name, file))
          continue
        }
        // 暂存的第一行不是记录
        const isEmpty =
          name === 'spool' && (await readFile(join(dir, file), 'utf8')).split('\n').length <= 2
        if (!isEmpty) left.push(join(name, file))
      }
    }
  }
  return [...open, ...left]
}

interface Said {
  who: 'user' | 'agent'
  text: string
  messageId?: string
  truncated?: true
  interrupted?: boolean
}

/**
 * 等到网页手里的和重新取的一样。中心停下来之前也要核对：没有推送的，下次连上时会重新取到，
 * 那以后就看不出来了
 */
export async function caughtUp({ api, sql, afterBackup }: Stack): Promise<void> {
  const machines = await sql<string>('SELECT to_json(id) FROM machine')
  await vi.waitFor(async () => {
    const now = await Promise.all(machines.map((id) => api.machine(id)))
    expect(machinesOf(api).map(seen)).toEqual(now.map(seen).sort(byId))
  }, patient)
  const sessions = await sql<string>('SELECT to_json(id) FROM session WHERE removed_at IS NULL')
  for (const id of sessions) {
    await vi.waitFor(async () => {
      const page = pageOf(api, id)
      const records = await api.records(id)
      expect(page.records.map(short)).toEqual(records.map(short))
      const reasons = reasonsOf(records)
      // 备份缺回合时，收到单独补正只能补一条告警，推送仍应告知回合已中止。
      if (
        afterBackup?.sessionId === id &&
        afterBackup.correctionOnly &&
        records.some((r) => r.turnId === afterBackup.prompt.turnId && r.kind === 'notice')
      ) {
        reasons.set(afterBackup.prompt.turnId, 'interrupted')
      }
      expect(page.reasons).toEqual(reasons)
      expect(page.session).toEqual(await api.session(id))
    }, patient)
  }
}

/** 每个会话的时间线和 agent 自己的历史一致，和推送过的也对得上。返回出现过的每段话 */
async function checkTimelines(s: Stack): Promise<string[]> {
  const prompts = (await s.agent.log())
    .filter(({ kind, method }) => kind === 'request' && method === 'session/prompt')
    .map(({ params }) => (params as { prompt: { text: string }[] }).prompt[0]!.text)
  if (s.sameText) expect(prompts).toEqual(s.sameText.delivered)
  else expect(prompts, 'a message has reached the agent twice').toEqual([...new Set(prompts)])

  const sessions = await s.sql<{ id: string; native: string | null }>(
    `SELECT json_build_object('id', id, 'native', native_session_id) FROM session ORDER BY id`,
  )
  const all: string[] = []
  for (const { id, native } of sessions) {
    const records = await s.api.records(id)
    const lost = s.afterBackup?.sessionId === id ? s.afterBackup.prompt : undefined
    if (lost) {
      // 只有恢复到旧备份时才会出现一个没有开头的回合。逐项核对它，其余回合照常检查。
      expect(records.filter((r) => r.turnId === lost.turnId)).toMatchObject([
        { kind: 'notice', body: { code: 'storage_error' } },
        ...(s.afterBackup?.correctionOnly
          ? []
          : [{ kind: 'turn_end', body: { reason: 'interrupted' } }]),
      ])
      checkTurns(records.filter((r) => r.turnId !== lost.turnId))
    } else checkTurns(records)
    const split = s.afterBackup?.sessionId === id ? s.afterBackup.correctionOnly : undefined
    if (split) {
      // 恢复到旧库会重用物理记录号。分别对照换库前的原记录和换库后的新记录，不能混查。
      const { pushes, fetched } = s.api
      checkPushed({ pushes: pushes.slice(0, split.boundary), fetched }, id, split.before)
      checkPushed({ pushes: pushes.slice(split.boundary), fetched }, id, records)
    } else checkPushed(s.api, id, records)
    const reasons = reasonsOf(records)
    /** 没有交到 agent 手里，它的历史里也就没有：没做成，或者正要交的时候边缘程序被杀 */
    const isLost = ({ turnId }: TimelineRecord, text: string) => {
      if (s.sameText?.unsent === turnId) return true
      if (prompts.includes(text)) return false
      const hasAnswer = records.some((r) => r.turnId === turnId && r.kind === 'agent_message')
      const reason = reasons.get(turnId)!
      return /^(failed|cancelled)$/.test(reason) || (reason === 'interrupted' && !hasAnswer)
    }
    const shown = records.flatMap((record): Said[] => {
      if (
        lost &&
        record.turnId === lost.turnId &&
        record.kind === (s.afterBackup?.correctionOnly ? 'notice' : 'turn_end')
      )
        return [{ who: 'user', text: lost.body.text }]
      if (record.kind === 'agent_message') {
        const interrupted = reasons.get(record.turnId) === 'interrupted'
        return [{ who: 'agent', messageId: record.messageId, interrupted, ...record.body }]
      }
      if (record.kind !== 'user_message') return []
      const { text } = record.body
      return isLost(record, text) ? [] : [{ who: 'user', text }]
    })
    const said = native === null ? [] : await historyOf(s, native)
    checkSaid(shown, said)
    all.push(...shown.map(({ text }) => text))
  }
  return [...all, ...prompts]
}

/** 太长的只看开头、长度和哈希，对不上的时候才读得了 */
function cut(text: string): string {
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 8)
  return text.length > 200 ? `${text.slice(0, 50)}… ${text.length} ${hash}` : text
}

const short = (record: TimelineRecord) =>
  'text' in record.body
    ? { ...record, body: { ...record.body, text: cut(record.body.text) } }
    : record

/** 在线时的心跳和上线前就断开的握手，都可能只更新最后在线时间，不推送 */
const seen = ({ lastSeenAt, ...machine }: Machine) =>
  machine.status === 'needs_upgrade' ? { ...machine, lastSeenAt } : machine
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1)

/** 每个结束了的回合是怎么结束的 */
const reasonsOf = (records: TimelineRecord[]): Map<string, string> =>
  new Map(records.flatMap((r) => (r.kind === 'turn_end' ? [[r.turnId, r.body.reason]] : [])))

/** 每个回合的记录连在一起：开头是用户的消息，最后是结尾，都只有一条，没有还在等的审批 */
function checkTurns(records: TimelineRecord[]): void {
  const ended = new Set<string>()
  let turnId: string | undefined
  for (const record of records) {
    const isFirst = turnId === undefined
    turnId ??= record.turnId
    expect(record.turnId, 'the records of two turns are mixed up').toBe(turnId)
    expect(record.kind === 'user_message', 'a turn begins with a message of the user').toBe(isFirst)
    if (record.kind === 'approval') expect(record.body.state.status).not.toBe('pending')
    if (record.kind !== 'turn_end') continue
    expect(ended.has(turnId), 'a turn has two ends').toBe(false)
    ended.add(turnId)
    turnId = undefined
  }
  expect(turnId, 'a turn has no end').toBeUndefined()
}

/** 网页手里的机器：最近一次连上时取了一遍，之后只靠推送 */
function machinesOf({ pushes, connections }: Api): Machine[] {
  const last = connections.at(-1)!
  const machines = new Map(last.machines.map((machine) => [machine.id, machine]))
  for (const push of pushes.slice(last.from)) {
    if (push.type === 'machine') machines.set(push.machine.id, push.machine)
    if (push.type === 'machine_removed') machines.delete(push.machineId)
  }
  return [...machines.values()].sort(byId)
}

/** 每次订阅这个会话：取到的记录，和到下一次订阅为止的推送。没来得及取的不算 */
type WatchFeed = Pick<Api, 'pushes' | 'fetched'>
const watchesOf = ({ pushes, fetched }: WatchFeed, id: string) => {
  const starts = pushes.flatMap((push, i) =>
    push.type === 'subscribed' && push.session.id === id ? [i] : [],
  )
  return starts.flatMap((start, i) => {
    const records = fetched.get(pushes[start]!)
    return records ? [{ records, pushes: pushes.slice(start, starts[i + 1]) }] : []
  })
}

/** 网页手里的会话：最近一次订阅之后取了一遍记录，别的都只靠推送 */
function pageOf(api: Api, id: string) {
  const last = watchesOf(api, id).at(-1)
  if (!last) throw new Error('nobody has watched this session')
  const records = new Map(last.records.map((record) => [record.id, record]))
  const reasons = reasonsOf(last.records)
  let session: Session | undefined
  for (const push of last.pushes) {
    if ('session' in push && push.session.id === id) session = push.session
    if (!('sessionId' in push) || push.sessionId !== id) continue
    if (push.type === 'record') records.set(push.record.id, push.record)
    if (push.type === 'turn' && push.turn.endedAt) reasons.set(push.turn.id, push.turn.status)
    if (push.type === 'approval') {
      const record = records.get(push.recordId)
      if (record?.kind !== 'approval') throw new Error('the page does not know this approval')
      const body = { ...record.body, state: push.state }
      records.set(record.id, { ...record, body })
    }
  }
  return { records: [...records.values()].sort((a, b) => a.id - b.id), reasons, session }
}

/** 推送过的和最后的时间线对得上，中心被杀之前的也是 */
function checkPushed(api: WatchFeed, id: string, records: TimelineRecord[]): void {
  for (const watch of watchesOf(api, id)) {
    // 被杀的时候，最后几条可能还没推送，但是中间不能缺
    const pushed = watch.pushes.flatMap((p) =>
      p.type === 'record' && p.sessionId === id ? p.record.id : [],
    )
    const known = new Set([...watch.records.map((record) => record.id), ...pushed])
    const missing = records.filter((r) => r.id <= Math.max(0, ...pushed) && !known.has(r.id))
    expect(missing.map(short), 'a record was not pushed').toEqual([])
  }
  const texts = new Map(
    records.flatMap((r) =>
      r.kind === 'agent_message' ? [[`${r.turnId} ${r.messageId}`, r.body.text]] : [],
    ),
  )
  const reasons = reasonsOf(records)
  for (const push of api.pushes) {
    if (push.type !== 'live' || push.sessionId !== id) continue
    if (push.event.kind !== 'message_delta') continue
    const { messageId, offset, text } = push.event
    const whole = texts.get(`${push.turnId} ${messageId}`)
    // 缺了几段不要紧。边缘程序被杀的时候，没说完的话没有记录
    if (whole === undefined) {
      expect(reasons.get(push.turnId), 'live text has no record').toBe('interrupted')
    } else {
      expect(whole.startsWith(text, offset), 'live text differs from its record').toBe(true)
    }
  }
}

/** agent 那边存下的：用户的消息，和它说完了的话 */
export async function historyOf(s: Stack, native: string): Promise<Said[]> {
  const file = join(s.agent.dir, 'state/sessions', `${native}.json`)
  // 收到第一条消息才有这个文件
  const saved = existsSync(file) ? await readFile(file, 'utf8') : '{"history":[]}'
  const { history } = JSON.parse(saved) as {
    history: {
      sessionUpdate: string
      messageId: string
      content: { text: string }
      segments: { at: number; length: number }[]
    }[]
  }
  const said: Said[] = []
  let start = 0
  for (const { sessionUpdate, messageId, content, segments } of history) {
    if (sessionUpdate === 'user_message_chunk') {
      start = said.push({ who: 'user', text: content.text })
    }
    if (sessionUpdate !== 'agent_message_chunk') continue
    // 历史把同一编号合成一条。按假 agent 自己记下的次序和长度还原原话。
    let offset = 0
    for (const { at, length } of segments) {
      const text = content.text.slice(offset, offset + length)
      said[start + at] = { who: 'agent', messageId, text }
      offset += length
    }
    expect(offset).toBe(content.text.length)
  }
  return said
}

/** 一段一段核对。编号后缀在同一适配器里跨回合累加，不能拿它当分段的位置。 */
export function checkSaid(shown: Said[], said: Said[]): void {
  const bytes = (text: string) => Buffer.byteLength(JSON.stringify(text))
  const limit = 1024 * 1024
  let i = 0
  for (const part of shown) {
    const original = said[i++]
    expect(original?.who, 'unexpected message').toBe(part.who)
    const { messageId } = original!
    let { text } = original!
    if (messageId !== undefined) {
      const id = part.messageId!
      const originalId = messageId.replaceAll('%', '%25').replaceAll('#', '%23')
      if (id !== originalId) {
        expect(id.startsWith(originalId)).toBe(true)
        expect(id.slice(originalId.length)).toMatch(/^#(?:[2-9]|[1-9]\d+)$/)
      }
      // 恢复时重放可能把还没记录的几段合成一条。这时也必须完整，截断不能吞掉下一段。
      if (part.interrupted && !part.truncated && part.text.length > text.length) {
        while (said[i]?.messageId === messageId) text += said[i++]!.text
      }
    }
    expect(bytes(part.text)).toBeLessThanOrEqual(limit)
    if (!part.truncated) {
      expect(part.text === text, 'a message differs from the history').toBe(true)
      continue
    }
    // 每段只允许丢掉实在放不下的尾巴。连引号最多 1 MiB。
    expect(text.startsWith(part.text), 'a truncated message differs from the history').toBe(true)
    const next = text.codePointAt(part.text.length)
    expect(next, 'a complete message was marked truncated').toBeDefined()
    expect(bytes(part.text + String.fromCodePoint(next!))).toBeGreaterThan(limit)
  }
  expect(i, 'a message is missing').toBe(said.length)
}

/** 断线的次数由代理核对，见 `Proxy.ends` */
const USUAL = 'not connected to the center: connecting'

/** 中心先接受 hello，再查机器。正好在这时停中心，可能还在读或尚未开始写。 */
const interruptedHello = new Set([
  'the hello cannot be checked: the server is stopping',
  'the hello cannot be checked: context canceled',
  'the hello cannot be checked: read the machine: context canceled',
])

/** 除了声明过的，还写了哪些警告、错误和日志之外的内容 */
export function complaints(written: string, warnings: string[]): string[] {
  let stopping = false
  return written.split('\n').filter((line) => {
    if (!line.startsWith('{')) return line !== ''
    const log = JSON.parse(line) as Partial<Record<string, string>>
    if (log['msg'] === 'server listening') stopping = false
    if (log['msg'] === 'the server ends its work') stopping = true
    if (/^(debug|info)$/i.test(log['level'] ?? '')) return false
    if (
      stopping &&
      log['level'] === 'WARN' &&
      log['msg'] === 'a machine cannot connect' &&
      // 连接已接收但还没读到 hello 时，中心不知道机器编号。
      (interruptedHello.has(log['reason'] ?? '') ||
        (log['machine'] === 'unknown' && log['reason'] === 'the server is stopping'))
    )
      return false
    const what = `${log['msg'] ?? log['message']}: ${log['reason'] ?? log['state']}`
    return ![USUAL, ...warnings].includes(what)
  })
}

/** 两边只写日志，没有不该有的警告和错误，里面没有凭证、目录，也没有对话的内容 */
export function checkLogs(
  s: Pick<Stack, 'written' | 'warnings' | 'secrets'>,
  texts: string[],
): void {
  const written = s.written()
  for (const text of texts) keepText(s.secrets, text)
  // 先检查原文，连断言失败也不把泄露的内容打印出来
  for (const value of hiddenValues(s.secrets, written.length)) {
    expect(written.includes(value), 'something private is in a log').toBe(false)
  }
  expect(complaints(written, s.warnings)).toEqual([])
}
