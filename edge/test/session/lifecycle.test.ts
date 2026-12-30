import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { queryObjects } from 'node:v8'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LiveEvent } from '@nerveagents/protocol'
import { codeOf } from '../../src/errors.js'
import { Session } from '../../src/session/session.js'
import { Turn } from '../../src/session/turn.js'
import { adaptersOf } from '../driver/helpers.js'
import type { Step } from '../fake-agent/scenario.js'
import {
  adapterPid,
  cleanup,
  GRACE_MS,
  IDLE_MS,
  liveTexts,
  noAdapters,
  slow,
  start,
  type Started,
} from './helpers.js'

afterEach(cleanup)

const say = (id: string, ...parts: string[]): Step => ({ do: 'message', id, parts })
const tool = (id: string, more = {}): Step => ({
  do: 'tool',
  id,
  kind: 'execute',
  titles: [id],
  ...more,
})
const gateOn = (file: string): Step => ({ do: 'gate', file })
const ask: Step = { do: 'permission', title: 'May I?' }
const touch = (s: Started, file: string) => writeFile(join(s.f.dir, file), '')
const requests = async (s: Started) =>
  (await s.f.log()).filter((e) => e.kind === 'request').map((e) => e.method)

/** 等到事件都处理过了：标题是回合里最后一步，看到它就说明前面的都到了 */
const seen = (s: Started, title: string) =>
  vi.waitFor(() => expect(s.info).toContainEqual({ title }), slow)
const title = (text: string): Step => ({ do: 'title', title: text })

describe('live events', { timeout: 30_000 }, () => {
  it('are not sent while nobody watches', async () => {
    const s = await start({ turns: [[say('m1', 'a', 'b'), tool('c1'), gateOn('go')]] })
    await s.prompt()
    await touch(s, 'go')
    await s.ended()
    expect(s.live).toEqual([])
  })

  it('start with everything unfinished, and add up to the records', async () => {
    const usage: Step = { do: 'usage', used: 10, size: 100 }
    const s = await start({
      turns: [
        [
          ...[say('m1', 'finished'), tool('done', { status: 'completed' }), tool('c1')],
          ...[usage, say('m2', 'half ', 'a\0 '), title('here'), gateOn('go')],
          ...[say('m2', 'sentence'), tool('c1', { titles: [], status: 'completed' })],
          ...[title('there'), gateOn('on'), say('m3', 'unseen')],
        ],
      ],
    })
    const turnId = await s.prompt()
    await seen(s, 'here')
    s.manager.setWatching('s1', true)
    const again: LiveEvent[] = [
      { kind: 'message_delta', messageId: 'm2', offset: 0, text: 'half a ' },
      {
        kind: 'activity',
        toolCallId: 'turn',
        toolKind: 'other',
        title: '',
        status: 'in_progress',
      },
      { kind: 'usage', used: 10, size: 100 },
    ]
    expect(s.live).toEqual(again.map((event) => ({ turnId, event })))
    // 每多一个人看就再报一遍
    s.manager.setWatching('s1', true)
    expect(s.live).toHaveLength(6)

    await touch(s, 'go')
    await seen(s, 'there')
    expect(s.live.slice(6).map(({ event }) => event)).toEqual([
      { kind: 'message_delta', messageId: 'm2', offset: 7, text: 'sentence' },
      { ...again[1], status: 'completed' },
    ])
    s.manager.setWatching('s1', false)
    await touch(s, 'on')
    await s.ended()
    expect(s.live).toHaveLength(8)
    const texts = s.records().flatMap((r) => (r.kind === 'agent_message' ? [r.body.text] : []))
    expect(texts).toEqual(['finished', 'half a sentence', 'unseen'])
    expect(liveTexts(s.live)).toEqual({ m2: 'half a sentence' })

    // 回合结束后没有未完的内容了，用量还在
    s.manager.setWatching('s1', true)
    expect(s.live.slice(8)).toEqual([{ turnId, event: again[2] }])
  })
})

describe('an idle session', { timeout: 30_000 }, () => {
  it('is closed after a while and goes on with the next message', async () => {
    const s = await start()
    await s.prompt()
    await s.ended()
    await s.clock.untilArmed(IDLE_MS)
    s.clock.advance(IDLE_MS - 1)
    // 又用过一次，重新计时
    await s.prompt()
    await s.ended()
    await s.clock.untilArmed(IDLE_MS)
    s.clock.advance(IDLE_MS - 1)
    expect((await requests(s)).filter((m) => m === 'initialize')).toHaveLength(1)
    s.clock.advance(1)
    await vi.waitFor(() => noAdapters(s.f), slow)

    await s.expectWorks()
    expect((await requests(s)).slice(-3)).toEqual([
      'initialize',
      'session/resume',
      'session/prompt',
    ])
  })

  it('is not closed during a turn or while an approval is pending', async () => {
    const s = await start({ turns: [[], [ask, gateOn('go')]] })
    await s.prompt()
    await s.ended()
    await s.clock.untilArmed(IDLE_MS)
    await s.prompt()
    const { approvalId } = (await s.recorded('approval_requested')).body
    s.clock.advance(3 * IDLE_MS)
    await s.manager.answerApproval('s1', approvalId, 'yes')
    s.clock.advance(3 * IDLE_MS)
    await touch(s, 'go')
    expect((await s.ended()).at(-1)!.body).toMatchObject({ reason: 'completed' })
    await s.expectWorks()
    expect((await requests(s)).filter((m) => m === 'initialize')).toHaveLength(1)
  })

  it('is closed after a change of the options too', async () => {
    const s = await start()
    await s.prompt()
    await s.ended()
    await s.clock.untilArmed(IDLE_MS)
    s.clock.advance(IDLE_MS)
    await vi.waitFor(() => noAdapters(s.f), slow)
    await s.setOption({})
    await s.clock.untilArmed(IDLE_MS)
    s.clock.advance(IDLE_MS)
    await vi.waitFor(() => noAdapters(s.f), slow)
  })
})

describe('changing an option', { timeout: 30_000 }, () => {
  async function closed(s: Started) {
    await s.prompt()
    await s.ended()
    await s.clock.untilArmed(IDLE_MS)
    s.clock.advance(IDLE_MS)
    await vi.waitFor(() => noAdapters(s.f), slow)
    s.info.length = 0
  }

  it('works while the session is open, also during a turn', async () => {
    const s = await start({ turns: [[gateOn('go')]] })
    await s.prompt()
    const { options } = await s.setOption({})
    expect(options.model!.current).toBe('fake-small')
    expect(s.info.at(-1)).toEqual({ options })
    expect(s.info).toHaveLength(2)
    await touch(s, 'go')
    await s.ended()
    await s.setOption({ option: 'effort', value: 'low' })
    await s.expectWorks()
    expect((await requests(s)).filter((m) => m === 'initialize')).toHaveLength(1)
  })

  it('opens a closed session, and uses the new value at once', async () => {
    const s = await start()
    await closed(s)
    const { options } = await s.setOption({ options: { model: 'fake-large', effort: 'low' } })
    expect(options).toMatchObject({ model: { current: 'fake-small' }, effort: { current: 'low' } })
    expect(s.info).toEqual([{ options }])
    const set = (await s.f.log()).filter((e) => e.method === 'session/set_config_option')
    expect(set.map((e) => (e.params as { value: string }).value)).toEqual(['fake-small', 'low'])
    await s.expectWorks()
  })

  it.each([
    ['the outdated one itself', 'model', 'fake-small', { model: 'fake-small', effort: 'high' }],
    ['another one', 'effort', 'low', { model: 'fake-large', effort: 'low' }],
  ] as const)('repairs a session with an outdated model: %s', async (_, option, value, after) => {
    const s = await start()
    await closed(s)
    const old = { model: 'gone', effort: 'high' }
    const { options } = await s.setOption({ options: old, option, value })
    expect(options.model!.current).toBe(after.model)
    expect(options.effort!.current).toBe(after.effort)
    await s.expectWorks()
  })

  it.each(['open', 'closed'])('refuses an invalid value: %s session', async (state) => {
    const s = await start()
    await closed(s)
    if (state === 'open') await s.setOption({})
    s.info.length = 0
    const refused = s.setOption({ option: 'effort', value: 'nope' })
    await expect(refused).rejects.toMatchObject({ code: 'option_invalid', option: 'effort' })
    const current = state === 'open' ? 'fake-small' : 'fake-large'
    expect(s.info.at(-1)!.options!.model!.current).toBe(current)
    await s.expectWorks()
  })
})

describe('closing a session', { timeout: 30_000 }, () => {
  it('leaves no process', async () => {
    const s = await start()
    await s.prompt()
    await s.ended()
    await s.manager.closeSession('s1')
    await noAdapters(s.f)
    expect(s.clock.armed(IDLE_MS)).toBe(0)
    await s.manager.closeSession('s1')
    await s.manager.closeSession('unknown')
  })

  it('gives up a change that waits, after everything else was done in order', async () => {
    const s = await start({ turns: [[], [gateOn('never')]] })
    await s.prompt()
    await s.ended()
    const [changed, , prompted] = await Promise.all([
      s.setOption({}),
      s.setOption({ option: 'effort', value: 'low' }),
      s.prompt(),
    ])
    expect(changed.options.model!.current).toBe('fake-small')
    expect(prompted).toBe('t2')
    // agent 看到的也是这个顺序
    await vi.waitFor(async () => expect(await s.sent()).toBe(2), slow)
    const log = (await s.f.log()).slice(-3)
    expect(log.map((e) => (e.params as { value?: string }).value)).toEqual([
      ...['fake-small', 'low'],
      undefined,
    ])
    const late = s.setOption({ option: 'effort', value: 'high' })
    const refused = expect(late).rejects.toMatchObject({ code: 'session_not_found' })
    await s.manager.closeSession('s1')
    await refused
    await noAdapters(s.f)
  })
})

describe('memory', { timeout: 60_000 }, () => {
  const count = (type: typeof Session | typeof Turn) => queryObjects(type, { format: 'count' })

  it('keeps no turn that has ended, and no session that nobody uses', async () => {
    // queryObjects 还是实验性的，第一次用会往输出里写一条警告
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const s = await start()
    const before = { turns: count(Turn), sessions: count(Session) }
    await s.prompt()
    await s.ended()
    await vi.waitFor(() => expect(s.marks.all()).toEqual([]), slow)
    expect(count(Turn)).toBe(before.turns)
    // 适配器还开着
    expect(count(Session)).toBe(before.sessions + 1)
    s.manager.setWatching('s1', true)
    s.manager.setWatching('s1', false)
    expect(count(Session)).toBe(before.sessions + 1)
    s.manager.setWatching('s1', true)
    s.clock.advance(IDLE_MS)
    await vi.waitFor(() => noAdapters(s.f), slow)
    // 还有人看
    expect(count(Session)).toBe(before.sessions + 1)
    s.manager.setWatching('s1', false)
    // 进程没了以后，会话管理可能还差一步才知道
    await vi.waitFor(() => expect(count(Session)).toBe(before.sessions), slow)

    // 从来没有打开过的
    s.manager.setWatching('s2', true)
    s.manager.setWatching('s2', false)
    await s.rescript({ startup: 'exit' })
    // 只留下代码：错误对象的调用栈会牵住会话
    const code = async (call: Promise<unknown>) =>
      codeOf(await call.catch((error: unknown) => error))
    expect(await code(s.prompt())).toBe('adapter_exited')
    expect(await code(s.setOption({}))).toBe('adapter_exited')
    // 会话删掉以后，不会再有人来说不看了
    s.manager.setWatching('s3', true)
    await s.manager.closeSession('s3')
    expect(count(Session)).toBe(before.sessions)
  })
})

describe('stopping', { timeout: 60_000 }, () => {
  const refused = { code: 'command_undelivered' }

  it('interrupts the running turns and leaves no process', async () => {
    const s = await start({ turns: [[say('m1', 'half'), ask]] })
    const first = s.prompt()
    const other = s.params({ sessionId: 's2', turnId: 'o1', nativeSessionId: null })
    await Promise.all([first, s.manager.prompt(other)])
    await s.recorded('approval_requested', 't1')
    await s.manager.stop()
    await noAdapters(s.f)
    expect(await s.ended('t1')).toMatchObject([
      { kind: 'agent_message', body: { text: 'half' } },
      { kind: 'approval_requested' },
      { kind: 'approval_resolved', body: { outcome: 'expired' } },
      { kind: 'turn_end', body: { reason: 'interrupted' } },
    ])
    expect(s.spool.pending('s2').at(-1)).toMatchObject({ body: { reason: 'interrupted' } })
    expect(s.marks.all()).toEqual([])
    expect(s.manager.runningTurns()).toEqual([])

    await expect(s.prompt()).rejects.toMatchObject(refused)
    await expect(s.setOption({})).rejects.toMatchObject(refused)
    const listing = s.manager.listOptions({ agent: 'codex', cwd: s.f.dir })
    await expect(listing).rejects.toMatchObject(refused)
    await s.manager.stop()
  })

  it('does not wait for an agent that ignores everything', async () => {
    const orphan: Step = { do: 'spawn_orphan', pidFile: 'orphan', holdOutput: true }
    const s = await start({
      turns: [[{ do: 'ignore_cancel' }, orphan, say('m1', 'x'), title('here'), { do: 'hang' }]],
    })
    await s.prompt()
    await seen(s, 'here')
    await s.manager.cancel('s1', 't1')
    expect(s.clock.armed(GRACE_MS)).toBe(1)
    await s.manager.stop()
    await noAdapters(s.f)
    expect(await s.ended()).toMatchObject([
      { kind: 'agent_message', body: { text: 'x' } },
      { kind: 'turn_end', body: { reason: 'interrupted' } },
    ])
  })

  it('waits for the adapters that only answered a question', async () => {
    const s = await start({ linger: 'never' })
    await s.manager.listOptions({ agent: 'codex', cwd: s.f.dir })
    await s.driver.detect()
    expect(await adaptersOf(s.f)).toHaveLength(2)
    await s.manager.stop()
    await noAdapters(s.f)
  })

  it('closes the driver after the sessions, also after one that reports an error', async () => {
    const left: number[][] = []
    const s = await start(
      {},
      {
        driver: (driver) => ({
          ...driver,
          async close() {
            left.push(await adaptersOf(s.f))
            await driver.close()
          },
        }),
      },
    )
    await s.prompt()
    await s.ended()
    expect(await adaptersOf(s.f)).toHaveLength(1)
    const [session] = s.opened
    const close = session!.close.bind(session)
    session!.close = async () => {
      await close()
      throw new Error('broken')
    }
    await s.manager.stop()
    expect(left).toEqual([[]])
  })

  it('gives up what is still opening', async () => {
    const s = await start({ startup: 'hang' })
    const calls = [
      s.prompt(),
      s.manager.setOption({
        ...{ sessionId: 's2', agent: 'codex', cwd: s.f.dir, nativeSessionId: 'x', options: {} },
        ...{ option: 'mode', value: 'agent' },
      }),
      s.manager.listOptions({ agent: 'codex', cwd: s.f.dir }),
    ].map((call) => expect(call).rejects.toMatchObject(refused))
    // 三个适配器都起来了，都不应答
    await vi.waitFor(async () => expect(await s.f.log()).toHaveLength(3), slow)
    await s.manager.stop()
    await noAdapters(s.f)
    await Promise.all(calls)
    expect(s.records()).toEqual([])
    expect(s.marks.all()).toEqual([])
    expect(await adapterPid(s.f)).toBeGreaterThan(0)
  })
})

it('并行调用仅有整体状态，快照、旧回合待发记录和日志均无工具细节', async () => {
  const s = await start({
    turns: [
      [
        tool('first_MARK', {
          titles: ['TITLE_MARK', 'CHANGE_MARK'],
          wire: { rawInput: { command: 'COMMAND_MARK' }, rawOutput: 'OUTPUT_MARK' },
        }),
        tool('second_MARK'),
        tool('first_MARK', { titles: [], status: 'completed' }),
        title('checkpoint'),
        gateOn('finish'),
        tool('second_MARK', { titles: [], status: 'completed' }),
      ],
    ],
  })
  s.manager.setWatching('s1', true)
  await s.prompt()
  await seen(s, 'checkpoint')
  s.manager.setWatching('s1', true)
  await touch(s, 'finish')
  await s.ended()
  expect(s.live.map(({ event }) => event)).toEqual(
    ['in_progress', 'in_progress', 'completed'].map((status) => ({
      kind: 'activity',
      title: '',
      toolKind: 'other',
      toolCallId: 'turn',
      status,
    })),
  )
  expect(s.records().map((r) => r.kind)).toEqual(['turn_end'])
  expect(JSON.stringify([s.live, s.records(), s.logs])).not.toContain('_MARK')
})
