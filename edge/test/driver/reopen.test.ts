import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAcpDriver } from '../../src/driver/acp/acp-driver.js'
import type { DriverEvent } from '../../src/driver/types.js'
import type { Scenario, Step } from '../fake-agent/scenario.js'
import {
  cleanup,
  expectNoAdapters,
  fake,
  methodsSeen,
  open,
  openOn,
  profileOf,
  reader,
  slow,
  type Fake,
} from './helpers.js'

afterEach(cleanup)

type Update = Record<string, unknown>

const chunkOf = (id: string, ...parts: string[]): Step => ({ do: 'message', id, parts })
const toolStep: Step = {
  do: 'tool',
  id: 't1',
  kind: 'execute',
  titles: ['ls'],
  status: 'completed',
}
const title: Step = { do: 'title', title: 'A title' }
const usageStep: Step = { do: 'usage', used: 10, size: 100 }
const activity = { type: 'activity', toolCallId: 't1', toolKind: 'execute' }

/** 跑一个回合就关掉，返回实时收到的事件和会话编号 */
async function once(scenario: Scenario) {
  const { f, session, until } = await open(scenario)
  session.prompt('go')
  const live = await until('turn_end')
  await session.close()
  return { f, live, nativeSessionId: session.nativeSessionId }
}

async function reload(f: Fake, nativeSessionId: string) {
  const session = await openOn(f, { nativeSessionId, replayHistory: true })
  return { session, ...reader(session) }
}

/** 重放出来的全部事件：发一条消息，取实时回合开始之前的那些 */
async function replayed(f: Fake, nativeSessionId: string): Promise<DriverEvent[]> {
  const { session, until } = await reload(f, nativeSessionId)
  session.prompt('next')
  const events = await until('turn_end')
  const firstLive = events.findIndex((e) => !('replayed' in e))
  expect(events.slice(firstLive).filter((e) => 'replayed' in e)).toEqual([])
  await session.close()
  return events.slice(0, firstLive)
}

/** 每条消息的编号和整段文字 */
function messages(events: DriverEvent[]) {
  const found = new Map<string, string>()
  for (const e of events) {
    if (e.type === 'message_delta') found.set(e.messageId, (found.get(e.messageId) ?? '') + e.text)
  }
  return [...found]
}

/** 改假 agent 存下的历史，造出它自己演不出来的重放 */
async function rewrite(f: Fake, id: string, change: (history: Update[]) => Update[]) {
  const dir = join(f.env.FAKE_AGENT_STATE!, 'sessions')
  expect(await readdir(dir)).toContain(`${id}.json`)
  const file = join(dir, `${id}.json`)
  const session = JSON.parse(await readFile(file, 'utf8')) as { history: Update[] }
  await writeFile(file, JSON.stringify({ ...session, history: change(session.history) }))
}

describe('reopening with the history', { timeout: 30_000 }, () => {
  it('replays the same ids and text, marked, before anything live', async () => {
    const turn = [chunkOf('m1', 'I will ', 'look.'), toolStep, chunkOf('m2', 'Done.')]
    const { f, live, nativeSessionId } = await once({ turns: [[...turn, title, usageStep]] })
    const { session, until } = await reload(f, nativeSessionId)
    expect(session.nativeSessionId).toBe(nativeSessionId)
    session.prompt('next')
    const events = await until('turn_end')
    const mark = { replayed: true }
    expect(events.slice(0, 5)).toEqual([
      { type: 'message_delta', messageId: 'm1', text: 'I will look.', ...mark },
      { type: 'message_done', messageId: 'm1', ...mark },
      { ...activity, title: 'ls', status: 'completed', ...mark },
      { type: 'message_delta', messageId: 'm2', text: 'Done.', ...mark },
      { type: 'message_done', messageId: 'm2', ...mark },
    ])
    expect(messages(events.slice(0, 5))).toEqual(messages(live))
    // 重放之后来的标题和用量是实时的，之后对话照常
    const rest = events.slice(5)
    expect(rest.filter((e) => 'replayed' in e)).toEqual([])
    expect(rest).toContainEqual({ type: 'title_changed', title: 'A title' })
    expect(rest).toContainEqual({ type: 'usage', used: 10, size: 100 })
    expect(messages(rest)).toEqual([['fake-reply-2', 'Done.']])
    expect(rest.at(-1)).toMatchObject({ type: 'turn_end', reason: 'completed' })
    expect(await methodsSeen(f)).toContain('session/load')
  })

  it('gives an interrupted tool call and an unfinished message', async () => {
    const run: Step = { do: 'tool', id: 't1', kind: 'execute', titles: ['ls'] }
    const talk = chunkOf('m2', 'half a ')
    const { f, session, until } = await open({
      turns: [[chunkOf('m1', 'on it'), run, talk, { do: 'wait' }]],
    })
    session.prompt('go')
    await until('activity')
    await until('message_delta')
    await session.close()
    expect(await replayed(f, session.nativeSessionId)).toEqual([
      expect.objectContaining({ messageId: 'm1' }),
      expect.objectContaining({ type: 'message_done', messageId: 'm1' }),
      { ...activity, title: 'ls', status: 'failed', replayed: true },
      { type: 'message_delta', messageId: 'm2', text: 'half a ', replayed: true },
      { type: 'message_done', messageId: 'm2', replayed: true },
    ])
  })

  it('numbers a message that goes on after a tool call as it did live', async () => {
    const turn = [chunkOf('m1', 'before '), toolStep, chunkOf('m1', 'after')]
    const { f, live, nativeSessionId } = await once({ turns: [turn] })
    expect(messages(live)).toEqual([
      ['m1', 'before '],
      ['m1#2', 'after'],
    ])
    // 假 agent 把一条消息合成一段重放：只有第一段的编号，文字是整条
    expect(messages(await replayed(f, nativeSessionId))).toEqual([['m1', 'before after']])
    // 适配器分段重放时，编号和实时的一样
    await rewrite(f, nativeSessionId, (history) => {
      const [user, message, tool, ...others] = history
      const part = (text: string) => ({ ...message, content: { type: 'text', text } })
      return [user!, part('before '), tool!, part('after'), ...others]
    })
    // 上一次重开时又说过一个回合，只比第一回合的
    expect(messages(await replayed(f, nativeSessionId)).slice(0, 2)).toEqual(messages(live))
  })

  it('shows a finished tool call once, also when an update without a status follows', async () => {
    const { f, nativeSessionId } = await once({ turns: [[toolStep]] })
    const late = { sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'ls -a' }
    await rewrite(f, nativeSessionId, (history) => [...history, late])
    expect((await replayed(f, nativeSessionId)).filter((e) => e.type === 'activity')).toEqual([
      { ...activity, title: 'ls -a', status: 'completed', replayed: true },
    ])
  })

  it('delivers a title from the middle of the replay in place, unmarked', async () => {
    const turn = [chunkOf('m1', 'a'), chunkOf('m2', 'b')]
    const { f, nativeSessionId } = await once({ turns: [turn] })
    const named = { sessionUpdate: 'session_info_update', title: 'Midway' }
    await rewrite(f, nativeSessionId, ([user, first, ...others]) => [
      user!,
      first!,
      named,
      ...others,
    ])
    const { until } = await reload(f, nativeSessionId)
    // 到第二条消息说完为止，都是重放
    const events = [...(await until('message_done')), ...(await until('message_done'))]
    expect(events.map((e) => e.type)).toEqual([
      'message_delta',
      'title_changed',
      'message_done',
      'message_delta',
      'message_done',
    ])
    expect(events[1]).toEqual({ type: 'title_changed', title: 'Midway' })
  })

  it('keeps tool calls of different turns apart, also with the same id', async () => {
    const { f, session, until } = await open({ turns: [[toolStep], [toolStep]] })
    for (const text of ['one', 'two']) {
      session.prompt(text)
      await until('turn_end')
    }
    await session.close()
    const events = await replayed(f, session.nativeSessionId)
    expect(events.filter((e) => e.type === 'activity')).toHaveLength(2)
  })

  it('does not time out while messages keep coming', async () => {
    const parts = Array.from({ length: 12 }, (_, i) => chunkOf(`m${i}`, `${i}`))
    const { f, nativeSessionId } = await once({ turns: [parts] })
    // 同一个状态目录，换一份重放得慢的剧本
    const file = f.env.FAKE_AGENT_SCENARIO!
    await writeFile(file, JSON.stringify({ replayGapMs: 500 }))
    const driver = createAcpDriver(profileOf(f), { responseTimeoutMs: 4000 })
    const started = Date.now()
    const session = await driver.open({ cwd: f.dir, nativeSessionId, replayHistory: true })
    try {
      expect(Date.now() - started).toBeGreaterThan(5000)
    } finally {
      await session.close()
    }
  })
})

describe('reopening without the history', { timeout: 30_000 }, () => {
  it('resumes, replays nothing and goes on', async () => {
    const { f, nativeSessionId } = await once({ turns: [[chunkOf('m1', 'hello')]] })
    const session = await openOn(f, { nativeSessionId })
    const { until } = reader(session)
    session.prompt('next')
    const events = await until('turn_end')
    expect(events.filter((e) => 'replayed' in e)).toEqual([])
    expect(messages(events)).toEqual([['fake-reply-2', 'Done.']])
    expect(await methodsSeen(f)).toContain('session/resume')
    expect(await methodsSeen(f)).not.toContain('session/load')
  })

  it.each([false, true])('sets the chosen options again (history: %s)', async (replayHistory) => {
    const { f, nativeSessionId } = await once({})
    const options = { model: 'fake-small', mode: 'read-only' }
    const session = await openOn(f, { nativeSessionId, replayHistory, options })
    expect(session.options.model?.current).toBe('fake-small')
    expect(session.options.mode?.current).toBe('read-only')
    await vi.waitFor(async () => {
      const set = (await f.log()).filter((e) => e.method === 'session/set_config_option')
      expect(set.map((e) => (e.params as { value: string }).value)).toContain('read-only')
    }, slow)
  })

  it.each([false, true])('reports a session that is gone (history: %s)', async (replayHistory) => {
    const f = await fake()
    const nativeSessionId = '00000000-0000-0000-0000-000000000000'
    await expect(openOn(f, { nativeSessionId, replayHistory })).rejects.toMatchObject({
      code: 'native_session_lost',
    })
    await expectNoAdapters(f)
  })

  it.each([false, true])('handles a refused option (history: %s)', async (replayHistory) => {
    const { f, nativeSessionId } = await once({})
    const input = { nativeSessionId, replayHistory, options: { model: 'gone', mode: 'read-only' } }
    await expect(openOn(f, input)).rejects.toMatchObject({
      code: 'option_invalid',
      option: 'model',
    })
    await expectNoAdapters(f)
    const session = await openOn(f, { ...input, skipRefusedOptions: true })
    expect(session.options.model?.current).toBe('fake-large')
    expect(session.options.mode?.current).toBe('read-only')
  })

  it('fails when the adapter exits during the replay', async () => {
    const { f, nativeSessionId } = await once({ turns: [[chunkOf('m1', 'hello')]] })
    await writeFile(f.env.FAKE_AGENT_SCENARIO!, JSON.stringify({ replayExitAfter: 1 }))
    await expect(openOn(f, { nativeSessionId, replayHistory: true })).rejects.toMatchObject({
      code: 'adapter_exited',
      message: expect.stringContaining('code 1'),
    })
    await expectNoAdapters(f)
  })

  it('takes a history without a session as a programming error', async () => {
    const f = await fake()
    await expect(openOn(f, { replayHistory: true })).rejects.toMatchObject({ code: 'internal' })
    expect(await f.log()).toEqual([])
  })
})
