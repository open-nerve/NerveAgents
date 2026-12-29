// 每个测试最后都核对的事，不管中间出过什么故障
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import type { Session, TimelineRecord } from '@nerveagents/protocol'
import { adaptersOf } from '../../edge/test/driver/helpers.js'
import { startedBy, stateDir } from '../../edge/test/edge-helpers.js'
import { patient, type Api } from './api.js'
import type { Stack } from './stack.js'

export async function checkAll(s: Stack): Promise<void> {
  await vi.waitFor(async () => expect(await unfinished(s)).toEqual([]), patient)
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
    for (const name of ['spool', 'commands', 'turns']) {
      const dir = stateDir({ ...s.config, home }, name)
      for (const file of await readdir(dir)) {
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
}

/** 每个会话的时间线和 agent 自己的历史一致，和网页手里的也一致。返回出现过的每段话 */
async function checkTimelines(s: Stack): Promise<string[]> {
  const prompts = (await s.agent.log())
    .filter(({ kind, method }) => kind === 'request' && method === 'session/prompt')
    .map(({ params }) => (params as { prompt: { text: string }[] }).prompt[0]!.text)
  expect(prompts, 'a message has reached the agent twice').toEqual([...new Set(prompts)])

  const sessions = await s.sql<{ id: string; native: string | null }>(
    `SELECT json_build_object('id', id, 'native', native_session_id) FROM session ORDER BY id`,
  )
  const all: string[] = []
  for (const { id, native } of sessions) {
    const records = await s.api.records(id)
    const reasons = checkTurns(records)
    await vi.waitFor(async () => {
      const page = pageOf(s.api, id)
      expect(page.records.map(short)).toEqual(records.map(short))
      expect(Object.fromEntries(page.turns)).toEqual(Object.fromEntries(reasons))
      expect(page.session).toEqual(await s.api.session(id))
    }, patient)
    const shown = records.flatMap((record): Said[] => {
      if (record.kind === 'agent_message') return [{ who: 'agent', text: record.body.text }]
      if (record.kind !== 'user_message') return []
      const { text } = record.body
      // 没做成的，可能没有交到 agent 手里，它的历史里也就没有
      const isLost = /^(failed|cancelled)$/.test(reasons.get(record.turnId)!)
      return isLost && !prompts.includes(text) ? [] : [{ who: 'user', text }]
    })
    const said = native === null ? [] : await historyOf(s, native)
    expect(joined(shown, said).map(brief)).toEqual(said.map(brief))
    all.push(...shown.map(({ text }) => text))
  }
  return [...all, ...prompts]
}

/** 太长的只看开头、长度和哈希，对不上的时候才读得了 */
function cut(text: string): string {
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 8)
  return text.length > 200 ? `${text.slice(0, 50)}… ${text.length} ${hash}` : text
}

const brief = ({ who, text }: Said) => `${who}: ${cut(text)}`
const short = (record: TimelineRecord) =>
  'text' in record.body ? { ...record, body: { text: cut(record.body.text) } } : record

/**
 * 每个回合的记录连在一起：开头是用户的消息，最后是结尾，都只有一条，没有还在等的审批。
 * 返回每个回合是怎么结束的
 */
function checkTurns(records: TimelineRecord[]): Map<string, string> {
  const reasons = new Map<string, string>()
  let turnId: string | undefined
  for (const record of records) {
    const isFirst = turnId === undefined
    turnId ??= record.turnId
    expect(record.turnId, 'the records of two turns are mixed up').toBe(turnId)
    expect(record.kind === 'user_message', 'a turn begins with a message of the user').toBe(isFirst)
    if (record.kind === 'approval') expect(record.body.state.status).not.toBe('pending')
    if (record.kind !== 'turn_end') continue
    expect(reasons.has(turnId), 'a turn has two ends').toBe(false)
    reasons.set(turnId, record.body.reason)
    turnId = undefined
  }
  expect(turnId, 'a turn has no end').toBeUndefined()
  return reasons
}

/** 网页手里的会话：每次订阅之后取一遍记录，别的都只靠推送 */
function pageOf({ pushes, fetched }: Api, id: string) {
  const records = new Map<number, TimelineRecord>()
  const turns = new Map<string, string>()
  let session: Session | undefined
  for (const push of pushes) {
    if ('session' in push && push.session.id === id) {
      session = push.session
      for (const record of fetched.get(push) ?? []) {
        records.set(record.id, record)
        if (record.kind === 'turn_end') turns.set(record.turnId, record.body.reason)
      }
    }
    if (!('sessionId' in push) || push.sessionId !== id) continue
    if (push.type === 'record') records.set(push.record.id, push.record)
    if (push.type === 'turn') turns.set(push.turn.id, push.turn.status)
    if (push.type === 'approval') {
      const record = records.get(push.recordId)
      if (record?.kind !== 'approval') throw new Error('the page does not know this approval')
      const body = { ...record.body, state: push.state }
      records.set(record.id, { ...record, body })
    }
  }
  return { records: [...records.values()].sort((a, b) => a.id - b.id), turns, session }
}

/** agent 那边存下的：用户的消息，和它说完了的话 */
async function historyOf(s: Stack, native: string): Promise<Said[]> {
  const file = join(s.agent.dir, 'state/sessions', `${native}.json`)
  // 收到第一条消息才有这个文件
  const saved = existsSync(file) ? await readFile(file, 'utf8') : '{"history":[]}'
  const { history } = JSON.parse(saved) as {
    history: { sessionUpdate: string; content: { text: string } }[]
  }
  return history.flatMap(({ sessionUpdate, content }): Said[] => {
    if (sessionUpdate === 'user_message_chunk') return [{ who: 'user', text: content.text }]
    return sessionUpdate === 'agent_message_chunk' ? [{ who: 'agent', text: content.text }] : []
  })
}

/** 被工具调用隔开的一条，在中心是几段，在 agent 的历史里是一条。照着 `said` 接起来 */
function joined(shown: Said[], said: Said[]): Said[] {
  const result: Said[] = []
  for (const one of shown) {
    const last = result.at(-1)
    const whole = said[result.length - 1]
    if (
      last?.who === 'agent' &&
      one.who === 'agent' &&
      whole?.text.startsWith(last.text + one.text)
    ) {
      last.text += one.text
    } else {
      result.push({ ...one })
    }
  }
  return result
}

/** 断线的次数由代理核对，见 `Proxy.ends` */
const USUAL = 'not connected to the center: connecting'

/** 两边只写日志，没有不该有的警告和错误，里面没有凭证、目录，也没有对话的内容 */
function checkLogs(s: Stack, texts: string[]): void {
  const written = s.written()
  const complaints = written.split('\n').filter((line) => {
    if (!line.startsWith('{')) return line !== ''
    const log = JSON.parse(line) as Record<string, string>
    if (!/^(warn|error)$/i.test(log['level']!)) return false
    const what = `${log['msg'] ?? log['message']}: ${log['reason'] ?? log['state']}`
    return ![USUAL, ...s.warnings].includes(what)
  })
  expect(complaints).toEqual([])
  const titles = s.api.pushes.flatMap((push) => {
    if ('session' in push) return push.session.title ?? []
    if (push.type === 'live') return 'title' in push.event ? push.event.title : []
    return push.type === 'record' && 'title' in push.record.body ? push.record.body.title : []
  })
  for (const secret of [...s.secrets, s.agent.dir, ...titles, ...texts]) {
    // 不能把它打出来
    expect(written.includes(secret), 'something private is in a log').toBe(false)
  }
}
