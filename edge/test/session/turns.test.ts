import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DurableRecord } from '@nerveagents/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RecordSink } from '../../src/session/session-manager.js'
import { EdgeError } from '../../src/errors.js'
import type { DriverEvent } from '../../src/driver/types.js'
import { hashPrompt } from '../../src/store/running-turns.js'
import { methodsSeen } from '../driver/helpers.js'
import { gate } from '../store/helpers.js'
import type { Step } from '../fake-agent/scenario.js'
import { cleanup, liveTexts, RETRY_MS, slow, start, stubDriver, type Started } from './helpers.js'

afterEach(cleanup)

const say = (id: string, ...parts: string[]): Step => ({ do: 'message', id, parts })
const ls: Step = { do: 'tool', id: 'c1', kind: 'execute', titles: ['ls'], status: 'completed' }
const wait: Step = { do: 'wait' }
const waitGo: Step = { do: 'gate', file: 'go' }
const go = (s: Started) => writeFile(join(s.f.dir, 'go'), '')
const at = '2026-12-28T00:00:00.000Z'
const usage = { inputTokens: 20, outputTokens: 10, totalTokens: 30 }

const count = async (s: Started, method: string) =>
  (await methodsSeen(s.f)).filter((seen) => seen === method).length

describe('a turn', { timeout: 30_000 }, () => {
  it('creates the native session with the first message, and keeps it', async () => {
    const s = await start()
    s.manager.setWatching('s1', true)
    expect(await s.f.log()).toEqual([])
    const first = await s.manager.prompt(s.params())
    expect(first.nativeSessionId).toBe(s.opened[0]!.nativeSessionId)
    await s.ended()
    s.known.native = first.nativeSessionId
    await s.expectWorks()
    expect(await count(s, 'session/new')).toBe(1)
    expect(await count(s, 'session/resume')).toBe(0)
    expect(await count(s, 'session/prompt')).toBe(2)
  })

  it('writes exactly these records', async () => {
    const turn = [say('m1', 'I will ', 'look.'), ls, waitGo, say('m2', 'Done.')]
    const s = await start({ turns: [turn] })
    const turnId = await s.prompt({ lastSeq: 40 })
    expect(s.manager.runningTurns()).toEqual([{ sessionId: 's1', turnId }])
    await s.recorded('agent_message')
    s.clock.advance(1234)
    await go(s)
    await s.ended()
    const later = '2026-12-28T00:00:01.234Z'
    expect(s.records()).toEqual([
      {
        seq: 41,
        turnId,
        at,
        kind: 'agent_message',
        nativeId: 'm1',
        body: { text: 'I will look.' },
      },
      {
        seq: 42,
        turnId,
        at: later,
        kind: 'agent_message',
        nativeId: 'm2',
        body: { text: 'Done.' },
      },
      {
        seq: 43,
        turnId,
        at: later,
        kind: 'turn_end',
        body: { reason: 'completed', usage, durationMs: 1234 },
      },
    ])
    expect(s.manager.runningTurns()).toEqual([])
  })

  it('marks the turn before the message is handed over, and clears it after the end', async () => {
    const steps: string[] = []
    const s = await start(
      { turns: [[say('m1', 'one'), ls, say('m2', 'two')]] },
      {
        marks: (marks) => ({
          ...marks,
          async mark(sessionId, turn) {
            await marks.mark(sessionId, turn)
            steps.push('mark')
          },
          async addNativeId(sessionId, nativeId, text) {
            steps.push(`add ${nativeId} ${text}`)
            await marks.addNativeId(sessionId, nativeId, text)
          },
          async clear(sessionId) {
            steps.push('clear')
            await marks.clear(sessionId)
          },
        }),
        records: (spool) => ({
          async append(sessionId, record, lastSeq) {
            const seq = await spool.append(sessionId, record, lastSeq)
            steps.push(record.kind)
            return seq
          },
        }),
        driver: (driver) => ({
          ...driver,
          async open(input) {
            const session = await driver.open(input)
            steps.push('open')
            const handOver = session.prompt.bind(session)
            session.prompt = (text) => {
              steps.push('hand over')
              handOver(text)
            }
            return session
          },
        }),
      },
    )
    const turnId = await s.prompt({ options: { mode: 'agent' }, lastSeq: 3 })
    expect(s.marks.all()).toMatchObject([
      { sessionId: 's1', turnId, cwd: s.f.dir, options: { mode: 'agent' }, lastSeq: 3 },
    ])
    expect(s.marks.all()[0]!.nativeSessionId).toBe(s.known.native)
    await s.ended()
    await vi.waitFor(() => expect(s.marks.all()).toEqual([]), slow)
    expect(steps).toEqual([
      ...['open', 'mark', 'hand over'],
      ...['add m1 one', 'agent_message', 'add m2 two', 'agent_message'],
      ...['turn_end', 'clear'],
    ])
  })

  it('can be found in the replay by its mark, also when the session went on elsewhere', async () => {
    const texts = ['go', ' go on\r\n🙂 ', 'later']
    const s = await start({
      turns: [[say('m1', 'one')], [say('m2', 'two'), ls, wait], [say('m3', 'three')]],
    })
    await s.prompt({ text: texts[0]! })
    await s.ended()
    await vi.waitFor(() => expect(s.marks.all()).toEqual([]), slow)
    await s.prompt({ text: texts[1]! })
    await s.recorded('agent_message')
    const [mark] = s.marks.all()
    await s.manager.stop()
    const input = { cwd: s.f.dir, nativeSessionId: s.known.native! }

    /** 关掉之后，攒下的事件照样读得到 */
    const eventsOf = async (replayHistory: boolean, text?: string) => {
      const session = await s.driver.open({ ...input, replayHistory })
      const events: DriverEvent[] = []
      if (text !== undefined) {
        session.prompt(text)
        for await (const event of session.events) {
          if (event.type === 'turn_end') break
        }
      }
      await session.close()
      if (text === undefined) for await (const event of session.events) events.push(event)
      return events
    }
    // 用户在终端里接着聊
    await eventsOf(false, texts[2])

    const events = await eventsOf(true)
    const starts = events.flatMap((e, at) => (e.type === 'turn_started' ? [{ at, ...e }] : []))
    expect(starts.map((e) => e.text)).toEqual(texts)
    const found = starts.findLastIndex((e) => hashPrompt(e.text) === mark!.promptHash)
    expect(found).toBe(1)
    const mine = events.slice(starts[found]!.at, starts[found + 1]!.at)
    expect(mine.flatMap((e) => (e.type === 'message_done' ? [e.messageId] : []))).toEqual(['m2'])
  })

  it('refuses another message until it has ended', async () => {
    const s = await start({ turns: [[waitGo]] })
    const busy = { code: 'turn_in_progress' }
    const opening = s.prompt()
    // 还在打开会话的时候也算占用
    expect(s.manager.runningTurns()).toEqual([{ sessionId: 's1', turnId: 't1' }])
    await expect(s.manager.prompt(s.params())).rejects.toMatchObject(busy)
    await opening
    await expect(s.manager.prompt(s.params())).rejects.toMatchObject(busy)
    // 别的会话不受影响
    await s.manager.prompt(s.params({ sessionId: 's2', turnId: 'other', nativeSessionId: null }))
    await go(s)
    await s.ended('t1')
    await s.expectWorks()
    expect(s.records('t2')).toEqual([])
  })

  it('goes on with the native session in another process', async () => {
    const before = await start()
    await before.prompt()
    await before.ended()
    await before.manager.stop()

    const s = await start({}, { fake: before.f })
    s.known.native = before.known.native
    await s.prompt()
    expect(await s.ended()).toMatchObject([
      { kind: 'agent_message', body: { text: 'Done.' } },
      { kind: 'turn_end' },
    ])
    expect(s.known.native).toBe(before.known.native)
    expect(await count(s, 'session/new')).toBe(1)
    expect(await count(s, 'session/resume')).toBe(1)
  })

  it('records a failed turn with what the agent says', async () => {
    const s = await start({ turns: [[say('m1', 'hm'), { do: 'fail', message: 'overloaded' }]] })
    await s.prompt()
    expect(await s.ended()).toEqual([
      { kind: 'agent_message', body: { text: 'hm' } },
      {
        kind: 'turn_end',
        body: { reason: 'failed', message: 'Internal error: overloaded', durationMs: 0 },
      },
    ])
    expect(JSON.stringify(s.logs)).not.toContain('overloaded')
    await s.expectWorks()
  })

  it('cuts a message of several MiB', async () => {
    const part = '😀 "text"\n'.repeat(50_000)
    const s = await start({ turns: [[say('m1', part, part, part, part, part)]] })
    s.manager.setWatching('s1', true)
    await s.prompt()
    const [message] = await s.ended()
    const { text, truncated } = message!.body as { text: string; truncated?: true }
    expect(truncated).toBe(true)
    expect(part.repeat(5).startsWith(text)).toBe(true)
    const bytes = Buffer.byteLength(JSON.stringify(text))
    expect(bytes).toBeLessThanOrEqual(1024 * 1024)
    expect(bytes).toBeGreaterThan(1024 * 1024 - 4)
    // 实时的也停在同一个地方
    expect(liveTexts(s.live).m1).toBe(text)
    await s.expectWorks()
  })
})

describe('a turn that cannot start', { timeout: 30_000 }, () => {
  /** 没有开始：没有记录、没有标记，agent 没收到消息 */
  async function expectNothing(s: Started, sent = 0) {
    expect(s.records()).toEqual([])
    expect(s.marks.all()).toEqual([])
    expect(s.manager.runningTurns()).toEqual([])
    expect(await s.sent()).toBe(sent)
  }

  it('reports the latest options before an invalid one', async () => {
    const s = await start()
    const refused = s.prompt({ options: { model: 'fake-small', effort: 'nope' } })
    await expect(refused).rejects.toMatchObject({ code: 'option_invalid', option: 'effort' })
    expect(s.info).toHaveLength(1)
    expect(s.info[0]!.options).toMatchObject({
      model: { current: 'fake-small' },
      effort: { current: 'medium', choices: [{ value: 'low' }, {}, { value: 'high' }] },
    })
    await expectNothing(s)
    await s.expectWorks()
  })

  it('applies changed options to a session that is open', async () => {
    const s = await start()
    await s.prompt({ options: { model: 'fake-large' } })
    await s.ended()
    await s.prompt({ options: { model: 'fake-small', mode: 'agent' } })
    await s.ended()
    const log = await s.f.log()
    expect(log.filter((e) => e.method === 'session/set_config_option')).toMatchObject([
      { params: { configId: 'fake-model', value: 'fake-small' } },
    ])
    expect(log.at(-1)!.method).toBe('session/prompt')

    const refused = s.prompt({ options: { model: 'gone' } })
    await expect(refused).rejects.toMatchObject({ code: 'option_invalid', option: 'model' })
    expect(s.records('t3')).toEqual([])
    expect(s.info.at(-1)!.options!.model!.current).toBe('fake-small')
    await s.expectWorks()
  })

  it.each([
    ['is not signed in', { auth: { state: 'unauthenticated' } }, 'agent_not_signed_in'],
    ['does not start', { startup: 'exit' }, 'adapter_exited'],
  ] as const)('passes on that the agent %s', async (_, scenario, code) => {
    const s = await start(scenario)
    await expect(s.prompt()).rejects.toMatchObject({ code })
    await expectNothing(s)
    // 原因还在，结果一样，不会说回合还在进行
    await expect(s.prompt()).rejects.toMatchObject({ code })
  })

  it.each(['../x', '', 'a'.repeat(65)])('refuses the session id %j at once', async (sessionId) => {
    const s = await start()
    const invalid = { code: 'invalid_request' }
    await expect(s.prompt({ sessionId })).rejects.toMatchObject(invalid)
    await expect(s.setOption({ sessionId })).rejects.toMatchObject(invalid)
    s.manager.setWatching(sessionId, true)
    // 没有起适配器，也就没有留下原生会话
    expect(await s.f.log()).toEqual([])
    expect(s.manager.runningTurns()).toEqual([])
    await expect(s.manager.closeSession(sessionId)).rejects.toMatchObject(invalid)
    // 没有标记要清，不会一直重试
    expect(s.clock.armed(RETRY_MS)).toBe(0)
    await s.expectWorks()
  })

  it('refuses an agent it has no driver for', async () => {
    const s = await start()
    const agent = 'other' as 'codex'
    await expect(s.prompt({ agent })).rejects.toMatchObject({ code: 'agent_not_installed' })
    await expect(s.manager.listOptions({ agent, cwd: '/' })).rejects.toMatchObject({
      code: 'agent_not_installed',
    })
    await expectNothing(s)
  })

  it('hands nothing over when the turn cannot be marked', async () => {
    let broken = true
    const s = await start(
      {},
      {
        marks: (marks) => ({
          ...marks,
          mark: (...args) =>
            broken ? Promise.reject(new EdgeError('storage_error', 'full')) : marks.mark(...args),
        }),
      },
    )
    await expect(s.prompt()).rejects.toMatchObject({ code: 'storage_error' })
    await expectNothing(s)
    broken = false
    await s.expectWorks()
  })
})

describe('the order of the records', { timeout: 30_000 }, () => {
  it('stays the same on a slow disk, while the events go on', async () => {
    const slowDisk = gate()
    let writing = 0
    const s = await start(
      { turns: [[say('m1', 'one'), ls, say('m2', 'two'), ls, say('m3', 'three')]] },
      {
        records: (spool): RecordSink => ({
          async append(...args) {
            expect(++writing).toBe(1)
            if (args[1].kind === 'agent_message') await slowDisk.opened
            const seq = await spool.append(...args)
            writing--
            return seq
          },
        }),
      },
    )
    s.manager.setWatching('s1', true)
    await s.prompt()
    // 第一条还没写完，后面的事件照样读到了
    await vi.waitFor(() => expect(JSON.stringify(s.live)).toContain('three'), slow)
    expect(s.records()).toEqual([])
    slowDisk.open()
    const text = (r: { body: DurableRecord['body'] }) => ('text' in r.body ? r.body.text : '')
    expect((await s.ended()).map((r) => text(r) || r.kind)).toEqual([
      ...['one', 'two', 'three'],
      'turn_end',
    ])
  })
})

describe('what is reported about the session', { timeout: 30_000 }, () => {
  it('is the whole set once after opening, and changes only', async () => {
    const title: Step = { do: 'title', title: 'Fix\0 it' }
    const change: Step = { do: 'set_option', option: 'fake-effort', value: 'high' }
    const empty: Step = { do: 'title', title: '\0' }
    const s = await start({ turns: [[title, title, empty, change, change]] })
    await s.prompt({ options: { model: 'fake-small' } })
    await s.ended()
    const first = s.info[0]!.options!
    expect(first).toMatchObject({ model: { current: 'fake-small' }, effort: { current: 'medium' } })
    expect(s.info).toEqual([
      { options: first },
      { title: 'Fix it' },
      { options: { ...first, effort: { ...first.effort, current: 'high' } } },
    ])
  })

  it('has titles of 4 KiB at most, of the session and of its tool calls', async () => {
    // 4 KiB 连引号，截在一个表情的中间
    const long = `${'x'.repeat(4096 - 2 - 3)}😀 and more`
    const cut = 'x'.repeat(4096 - 2 - 3)
    const exact = 'y'.repeat(4096 - 2)
    const call = (id: string, title: string): Step => ({
      ...{ do: 'tool', id, kind: 'execute', titles: [title] },
    })
    const named = (title: string): Step => ({ do: 'title', title })
    const turn = [call('c1', long), call('c2', exact), named(long), named(exact), waitGo]
    const s = await start({ turns: [turn] })
    s.manager.setWatching('s1', true)
    await s.prompt()
    await vi.waitFor(() => expect(s.info).toHaveLength(3), slow)
    expect(s.info.slice(1)).toEqual([{ title: cut }, { title: exact }])
    const titles = () =>
      s.live.flatMap(({ event }) => (event.kind === 'activity' ? [event.title] : []))
    expect(titles()).toEqual([cut, exact])
    // 后来才看的人也一样
    s.manager.setWatching('s1', true)
    expect(titles()).toEqual([cut, exact, cut, exact])
    await go(s)
    await s.ended()
  })

  it('lists the options of a directory without a session', async () => {
    const s = await start()
    const { options } = await s.manager.listOptions({ agent: 'codex', cwd: s.f.dir })
    expect(options.model!.current).toBe('fake-large')
    expect(await count(s, 'session/new')).toBe(0)
  })
})

describe('what a driver may do', () => {
  it('leaves out numbers that are not counts', async () => {
    const bad = { inputTokens: -1, outputTokens: 1.5, totalTokens: 1e300 }
    const s = await start(
      {},
      {
        driver: () =>
          stubDriver((session) => {
            session.push({ type: 'usage', used: -1, size: 0.5 })
            session.push({ type: 'turn_end', reason: 'completed', usage: bad })
          }),
      },
    )
    s.manager.setWatching('s1', true)
    await s.prompt()
    expect(await s.ended()).toEqual([
      { kind: 'turn_end', body: { reason: 'completed', durationMs: 0 } },
    ])
    expect(s.live).toEqual([])
  })

  it('writes one end when the driver tells two, and the text it did not finish', async () => {
    const s = await start(
      {},
      {
        driver: () =>
          stubDriver((session) => {
            session.push({ type: 'message_delta', messageId: 'm1', text: 'half' })
            session.push({ type: 'turn_end', reason: 'completed' })
            session.push({ type: 'message_delta', messageId: 'm1', text: 'late' })
            session.push({ type: 'message_done', messageId: 'm1' })
            session.push({ type: 'turn_end', reason: 'failed' })
            session.end()
          }),
      },
    )
    await s.prompt()
    await vi.waitFor(() => expect(s.logs.map((l) => l.message)).toContain('adapter exited'))
    expect(await s.ended()).toEqual([
      { kind: 'agent_message', body: { text: 'half' } },
      { kind: 'turn_end', body: { reason: 'completed', durationMs: 0 } },
    ])
  })

  it('may end its events without a reason', async () => {
    const s = await start({}, { driver: () => stubDriver((session) => session.end()) })
    await s.prompt()
    expect(await s.ended()).toMatchObject([
      { kind: 'notice', body: { code: 'adapter_exited' } },
      { kind: 'turn_end', body: { reason: 'interrupted' } },
    ])
  })
})
