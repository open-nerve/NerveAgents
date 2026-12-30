import { Replay } from '../../src/driver/acp/reopen.js'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverEvent } from '../../src/driver/types.js'
import type { Scenario, Step } from '../fake-agent/scenario.js'
import {
  cleanup,
  expectNoAdapters,
  fake,
  methodsSeen,
  open,
  openOn,
  driverOf,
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
const activity = (status: string) =>
  expect.objectContaining({
    type: 'activity',
    first: true,
    replayed: true,
    ref: expect.objectContaining({ itemId: 't1' }),
    summary: expect.objectContaining({ status }),
  })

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

const started = (text: string) => ({ type: 'turn_started', replayed: true, text })
const turnsOf = (events: DriverEvent[]) => events.filter((e) => e.type === 'turn_started')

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
    expect(events.slice(0, 7)).toEqual([
      { type: 'title_changed', title: 'A title' },
      started('go'),
      { type: 'message_delta', messageId: 'm1', text: 'I will look.', ...mark },
      { type: 'message_done', messageId: 'm1', ...mark },
      activity('succeeded'),
      { type: 'message_delta', messageId: 'm2', text: 'Done.', ...mark },
      { type: 'message_done', messageId: 'm2', ...mark },
    ])
    expect(messages(events.slice(0, 7))).toEqual(messages(live))
    // 重放之后来的用量是实时的，之后对话照常
    const rest = events.slice(7)
    expect(rest.filter((e) => 'replayed' in e)).toEqual([])
    // 实时的回合没有这个事件：是谁开始的，发消息的人自己知道
    expect(turnsOf([...live, ...rest])).toEqual([])
    expect(rest).toContainEqual({ type: 'usage', used: 10, size: 100 })
    expect(messages(rest)).toEqual([['fake-reply-2', 'Done.']])
    expect(rest.at(-1)).toMatchObject({ type: 'turn_end', reason: 'completed' })
    expect(await methodsSeen(f)).toContain('session/load')
  })

  it('gives an interrupted tool call, and nothing of an unfinished message', async () => {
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
      started('go'),
      expect.objectContaining({ messageId: 'm1' }),
      expect.objectContaining({ type: 'message_done', messageId: 'm1' }),
      activity('unknown'),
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
    const replay = await replayed(f, nativeSessionId)
    expect(replay.filter((e) => e.type === 'activity')).toEqual([activity('succeeded')])
    expect(JSON.stringify(replay)).not.toContain('ls -a')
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
      'turn_started',
      'message_delta',
      'title_changed',
      'message_done',
      'message_delta',
      'message_done',
    ])
    expect(events[2]).toEqual({ type: 'title_changed', title: 'Midway' })
  })

  /** 两个回合，用户说的是 one 和 two */
  async function twice(turn: Step[]) {
    const { f, session, until } = await open({ turns: [turn, turn] })
    for (const text of ['one', 'two']) {
      session.prompt(text)
      await until('turn_end')
    }
    await session.close()
    return { f, nativeSessionId: session.nativeSessionId }
  }

  it('keeps tool calls of different turns apart, also with the same id', async () => {
    const { f, nativeSessionId } = await twice([toolStep])
    const events = await replayed(f, nativeSessionId)
    const done = activity('succeeded')
    expect(events).toEqual([started('one'), done, started('two'), done])
    const rows = events.filter((e) => e.type === 'activity')
    expect(rows[0]!.callKey).not.toBe(rows[1]!.callKey)
  })

  const userChunk = (text: string, messageId?: string): Update => ({
    sessionUpdate: 'user_message_chunk',
    ...(messageId !== undefined && { messageId }),
    content: { type: 'text', text },
  })
  const isUser = (update: Update) => update.sessionUpdate === 'user_message_chunk'

  it.each<[string, string[], Step]>([
    ['with ids', ['u1', 'u2'], chunkOf('m1', 'x')],
    ['without ids, a message in between', [], chunkOf('m1', 'x')],
    ['without ids, a tool call in between', [], toolStep],
  ])('starts one turn for a user message in several chunks: %s', async (_, ids, step) => {
    const { f, nativeSessionId } = await twice([step])
    const named = { sessionUpdate: 'session_info_update', title: 'Midway' }
    const image = { type: 'image', data: '', mimeType: 'image/png' }
    const first = [
      userChunk('\n on', ids[0]),
      named,
      { ...userChunk('', ids[0]), content: image },
      userChunk('e ', ids[0]),
    ]
    const second = [userChunk('tw', ids[1]), userChunk('o', ids[1])]
    await rewrite(f, nativeSessionId, (history) => {
      const [one, two] = history.filter((update) => !isUser(update))
      return [...first, one!, ...second, two!]
    })
    // 标题不带 replayed，所以不能用上面的办法分开；关掉以后，重放的事件照样读得到
    const session = await openOn(f, { nativeSessionId, replayHistory: true })
    await session.close()
    const events: DriverEvent[] = []
    for await (const event of session.events) events.push(event)
    expect(turnsOf(events)).toEqual([started('\n one '), started('two')])
    // agent 做的事排在它们自己的那一回合里
    const reply = step.do === 'tool' ? ['activity'] : ['message_delta', 'message_done']
    expect(events.map((e) => e.type)).toEqual([
      ...['turn_started', 'title_changed', ...reply],
      ...['turn_started', ...reply],
    ])
  })

  it('starts a turn for each user message, also when the agent said nothing to the first', async () => {
    const { f, nativeSessionId } = await twice([])
    expect(await replayed(f, nativeSessionId)).toEqual([started('one'), started('two')])
  })

  it('starts a turn for a user message without any text', async () => {
    const { f, nativeSessionId } = await twice([chunkOf('m1', 'x')])
    await rewrite(f, nativeSessionId, (history) =>
      history.map((update, i) =>
        i === 0
          ? { ...update, content: { type: 'resource_link', name: 'a', uri: 'file:///a' } }
          : update,
      ),
    )
    expect(turnsOf(await replayed(f, nativeSessionId))).toEqual([started(''), started('two')])
  })

  it('starts no turn for what comes before the first user message', async () => {
    const { f, nativeSessionId } = await twice([chunkOf('m1', 'x')])
    await rewrite(f, nativeSessionId, (history) => (isUser(history[0]!) ? history.slice(1) : []))
    const events = await replayed(f, nativeSessionId)
    expect(events.map((e) => e.type)).toEqual([
      'message_delta',
      'message_done',
      'turn_started',
      'message_delta',
      'message_done',
    ])
    expect(turnsOf(events)).toEqual([started('two')])
  })

  it('does not time out while messages keep coming', async () => {
    const parts = Array.from({ length: 12 }, (_, i) => chunkOf(`m${i}`, `${i}`))
    const { f, nativeSessionId } = await once({ turns: [parts] })
    // 同一个状态目录，换一份重放得慢的剧本
    const file = f.env.FAKE_AGENT_SCENARIO!
    await writeFile(file, JSON.stringify({ replayGapMs: 500 }))
    const driver = driverOf(f, { responseTimeoutMs: 4000 })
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

describe('a session that is open somewhere else', { timeout: 30_000 }, () => {
  it.each([false, true])('is refused until it is closed (history: %s)', async (replayHistory) => {
    const { f, session, until } = await open()
    session.prompt('go')
    await until('turn_end')
    const input = { nativeSessionId: session.nativeSessionId, replayHistory }
    await expect(openOn(f, input)).rejects.toMatchObject({
      code: 'session_in_use',
      message: 'the session is open in another program',
    })
    // 原来的那个照常用
    session.prompt('go on')
    expect((await until('turn_end')).at(-1)).toMatchObject({ reason: 'completed' })
    await session.close()
    await expectNoAdapters(f)
    const second = await openOn(f, input)
    second.prompt('again')
    expect((await reader(second).until('turn_end')).at(-1)).toMatchObject({ reason: 'completed' })
  })

  it('is the only invalid request that is told like this', async () => {
    // 每个请求都拒绝，不说原因
    const refuse = `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const error = { code: -32600, message: 'no' }
      console.log(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, error }))
    })`
    const f = await fake()
    const driver = driverOf(f, {}, { adapterCommand: [process.execPath, '-e', refuse] })
    await expect(driver.open({ cwd: f.dir })).rejects.toMatchObject({ code: 'internal' })
  })
})

it('按调用键保留同一条用户消息后的两个阶段', () => {
  const replay = new Replay()
  replay.userChunk({ content: { type: 'text', text: 'run' } })
  const itemId = 'repeat'
  for (const callKey of ['plan', 'build']) {
    replay.add({
      type: 'activity',
      first: true,
      executionId: 'turn',
      callKey,
      summary: { action: 'read_file', status: 'succeeded', runtime: 'unknown', history: 'unknown' },
      ref: {
        driver: 'codex',
        format: 1,
        bindingVersion: 1,
        scopeId: callKey,
        itemId,
        state: 'pending',
      },
    })
  }
  expect(replay.finish().filter((e) => e.type === 'activity')).toHaveLength(2)
})
