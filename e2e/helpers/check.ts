// 每个测试最后都核对的事，不管中间出过什么故障
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import type { TimelineRecord } from '@nerveagents/protocol'
import { adaptersOf } from '../../edge/test/driver/helpers.js'
import { startedBy, stateDir } from '../../edge/test/edge-helpers.js'
import { patient } from './api.js'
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
  expect(await startedBy(s.edge.home)).toEqual([])
  await s.end()
  // 停下来的时候也没有留下没收尾的
  expect(await unfinished(s)).toEqual([])
  checkLogs(s, texts)
}

/** 还没收尾的：中心的指令、回合和删除，边缘的暂存、指令和标记 */
async function unfinished(s: Stack): Promise<unknown[]> {
  const open = await s.sql(`
    SELECT json_build_array('command', kind, status) FROM command WHERE finished_at IS NULL
    UNION ALL SELECT json_build_array('turn', status) FROM turn WHERE ended_at IS NULL
    UNION ALL SELECT json_build_array('session to be closed') FROM session_tombstone
    UNION ALL SELECT json_build_array('removed session') FROM session WHERE removed_at IS NOT NULL`)
  const files = async (name: string) =>
    (await readdir(stateDir(s.config, name))).map((file) => join(name, file))
  const spool = await files('spool')
  // 第一行不是记录
  const lines = await Promise.all(
    spool.map(async (file) => (await readFile(stateDir(s.config, file), 'utf8')).split('\n')),
  )
  const waiting = spool.filter((_, i) => lines[i]!.length > 2)
  return [...open, ...waiting, ...(await files('commands')), ...(await files('turns'))]
}

interface Said {
  who: 'user' | 'agent'
  text: string
}

/** 每个会话的时间线和 agent 自己的历史一致。返回出现过的每段话 */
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
    checkTurns(records)
    const shown = records.flatMap((record): Said[] => {
      if (record.kind === 'agent_message') return [{ who: 'agent', text: record.body.text }]
      // 没有交到 agent 手里的，它的历史里也没有
      const known = record.kind === 'user_message' && prompts.includes(record.body.text)
      return known ? [{ who: 'user', text: record.body.text }] : []
    })
    const said = native === null ? [] : await historyOf(s, native)
    expect(joined(shown, said).map(brief)).toEqual(said.map(brief))
    all.push(...shown.map(({ text }) => text))
  }
  return [...all, ...prompts]
}

/** 太长的只看开头、长度和哈希，对不上的时候才读得了 */
function brief({ who, text }: Said): string {
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 8)
  return `${who}: ${text.length > 200 ? `${text.slice(0, 50)}… ${text.length} ${hash}` : text}`
}

/** 每个回合：一条用户的消息，恰好一个结尾，没有还在等的审批 */
function checkTurns(records: TimelineRecord[]): void {
  for (const turnId of new Set(records.map((record) => record.turnId))) {
    const turn = records.filter((record) => record.turnId === turnId)
    const count = (kind: TimelineRecord['kind']) => turn.filter((r) => r.kind === kind).length
    expect([turn[0]!.kind, count('user_message'), count('turn_end')]).toEqual([
      'user_message',
      1,
      1,
    ])
    const states = turn.flatMap((r) => (r.kind === 'approval' ? [r.body.state.status] : []))
    expect(states).not.toContain('pending')
  }
}

/** agent 那边存下的：用户的消息，和它说完了的话 */
async function historyOf(s: Stack, native: string): Promise<Said[]> {
  const file = join(s.agent.dir, 'state/sessions', `${native}.json`)
  const { history } = JSON.parse(await readFile(file, 'utf8')) as {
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

/** 每个测试都可能断线 */
const USUAL = 'not connected to the center'

/** 两边都没有不该有的警告和错误，日志里没有凭证，也没有对话的内容 */
function checkLogs(s: Stack, texts: string[]): void {
  const { center, edge } = s.logs()
  expect(center).not.toContain('DATA RACE')
  const complaints = `${center}\n${edge}`
    .split('\n')
    .filter((line) => /"level":"(warn|error)"/i.test(line))
    .filter((line) => ![USUAL, ...s.warnings].some((message) => line.includes(`"${message}"`)))
  expect(complaints).toEqual([])
  for (const secret of [...s.secrets, ...texts]) {
    // 不能把它打出来
    expect(
      center.includes(secret) || edge.includes(secret),
      'a credential or what was said is in a log',
    ).toBe(false)
  }
}
