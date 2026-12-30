import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import type { ErrorCode } from '@nerveagents/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentDriver, DriverEvent, DriverSession } from '../../src/driver/types.js'
import { EdgeError } from '../../src/errors.js'
import type { RecordSink } from '../../src/session/session-manager.js'
import { hashPrompt, openRunningTurns } from '../../src/store/running-turns.js'
import type { NewRecord } from '../../src/store/spool.js'
import { alive, openOn } from '../driver/helpers.js'
import type { Step } from '../fake-agent/scenario.js'
import { breakDir, gate } from '../store/helpers.js'
import {
  adapterPid,
  cleanup,
  GRACE_MS,
  IDLE_MS,
  noAdapters,
  RETRY_MS,
  slow,
  start,
  stubDriver,
  untilLost,
  type Started,
} from './helpers.js'

afterEach(cleanup)

const say = (id: string, ...parts: string[]): Step => ({ do: 'message', id, parts })
const ls: Step = { do: 'tool', id: 'c1', kind: 'execute', titles: ['ls'], status: 'completed' }
/** 一条还在跑的命令，适配器没了它也还在 */
const make: Step[] = [
  { do: 'tool', id: 'c2', kind: 'execute', titles: ['make'] },
  { do: 'spawn_orphan', pidFile: 'orphan', toolId: 'c2' },
]
const ask: Step = { do: 'permission', title: 'May I?' }
const wait: Step = { do: 'wait' }
const exit: Step = { do: 'exit', code: 3 }
const gateOn = (file: string): Step => ({ do: 'gate', file })
const touch = (s: Started, file: string) => writeFile(join(s.f.dir, file), '')
const orphanPid = async (s: Started) => Number(await readFile(join(s.f.dir, 'orphan'), 'utf8'))

const end = (reason: string) => ({
  kind: 'turn_end',
  body: expect.objectContaining({ reason }) as unknown,
})
const notice = (code: ErrorCode) => ({
  kind: 'notice',
  body: { code, message: expect.any(String) as string },
})
const text = (value: string) => ({ kind: 'agent_message', body: { text: value } })
const requested = expect.objectContaining({ kind: 'approval_requested' }) as unknown
const expired = {
  kind: 'approval_resolved',
  body: { approvalId: expect.any(String) as string, outcome: 'expired' },
}

/** 包一层记录的去处：`fail` 返回错误代码就写不进去 */
const failing =
  (fail: (record: NewRecord) => ErrorCode | undefined) =>
  (spool: RecordSink): RecordSink => ({
    append(sessionId, record, lastSeq) {
      const code = fail(record)
      if (code) return Promise.reject(new EdgeError(code, 'no'))
      return spool.append(sessionId, record, lastSeq)
    },
  })

describe('the adapter exits', { timeout: 30_000 }, () => {
  it('during a turn: the turn is interrupted, with a notice', async () => {
    const orphan: Step = { do: 'spawn_orphan', pidFile: 'orphan' }
    const s = await start({ turns: [[say('m1', 'half'), orphan, ask, wait]] })
    await s.prompt()
    await s.recorded('approval_requested')
    const { approvalId } = (await s.recorded('approval_requested')).body
    process.kill(await adapterPid(s.f), 'SIGKILL')
    await untilLost(s.f, s.opened[0]!)
    // 还在收拾，回合没有结束，但已经不能操作了
    expect(s.manager.runningTurns()).toHaveLength(1)
    await expect(s.manager.answerApproval('s1', approvalId, 'yes')).rejects.toMatchObject({
      code: 'approval_not_pending',
    })
    await expect(s.manager.prompt(s.params())).rejects.toMatchObject({ code: 'turn_in_progress' })
    expect(await s.ended('t1')).toEqual([
      text('half'),
      requested,
      expired,
      notice('adapter_exited'),
      end('interrupted'),
    ])
    // 先收拾完它留下的进程，才记中断
    expect(await alive(await orphanPid(s))).toBe(false)
    await s.expectWorks()
    expect((await s.f.log()).map((e) => e.method)).toContain('session/resume')
  })

  it('after a cancel, before it was closed by force: the turn is cancelled', async () => {
    const s = await start({ turns: [[{ do: 'ignore_cancel' }, gateOn('go'), exit]] })
    await s.prompt()
    await s.manager.cancel('s1', 't1')
    await touch(s, 'go')
    // 用户要它停，它停了
    expect(await s.ended()).toEqual([end('cancelled')])
    expect(s.clock.armed(GRACE_MS)).toBe(0)
    await s.expectWorks()
  })

  it('in the middle of a message: the text so far is kept', async () => {
    const s = await start({ turns: [[say('m1', 'half ', 'a sentence'), exit]] })
    await s.prompt()
    expect(await s.ended()).toEqual([
      text('half a sentence'),
      notice('adapter_exited'),
      end('interrupted'),
    ])
    await s.expectWorks()
  })

  it('without a turn: only a line in the log', async () => {
    const s = await start({ turns: [[{ do: 'after_turn', steps: [exit] }]] })
    await s.prompt()
    await s.ended()
    await vi.waitFor(() => {
      expect(s.logs).toContainEqual({
        level: 'warn',
        message: 'adapter exited',
        fields: { sessionId: 's1', code: 'adapter_exited', reason: 'adapter exited (code 3)' },
      })
    }, slow)
    expect(s.records().map((r) => r.kind)).toEqual(['turn_end'])
    await s.expectWorks()
  })

  it('just before a message: waits for its cleanup, opens again and hands it over', async () => {
    // 组里剩下的进程不理 SIGTERM，要收拾好几秒
    const orphan: Step = { do: 'spawn_orphan', pidFile: 'orphan' }
    const s = await start({ turns: [[orphan, { do: 'after_turn', steps: [exit] }]] })
    await s.prompt()
    await s.ended()
    await untilLost(s.f, s.opened[0]!)
    expect(await alive(await orphanPid(s))).toBe(true)
    await s.prompt()
    expect(await alive(await orphanPid(s))).toBe(false)
    expect(s.opened).toHaveLength(2)
    expect(await s.ended()).toEqual([text('Done.'), end('completed')])
    expect(await s.sent()).toBe(2)
    await s.expectWorks()
  })

  it.each([1, 2])('right after opening, %i time(s) in a row', async (times) => {
    let left = times
    const s = await start(
      {},
      {
        driver: (driver) => ({
          ...driver,
          async open(input) {
            const session = await driver.open(input)
            if (left-- > 0) {
              process.kill(await adapterPid(s.f), 'SIGKILL')
              await untilLost(s.f, session)
            }
            return session
          },
        }),
      },
    )
    if (times === 1) {
      await s.prompt()
      expect(await s.ended()).toEqual([text('Done.'), end('completed')])
    } else {
      // 只重试一次
      await expect(s.prompt()).rejects.toMatchObject({ code: 'adapter_exited' })
      expect(s.records()).toEqual([])
      expect(s.marks.all()).toEqual([])
    }
    expect(s.opened).toHaveLength(2)
    await s.expectWorks()
  })

  it('during a turn, while an option is being changed: opens again and changes it', async () => {
    const s = await start({ turns: [[wait]], silentOn: 'setOption' })
    await s.prompt()
    const changed = s.setOption({})
    await vi.waitFor(async () => {
      expect((await s.f.log()).map((e) => e.method)).toContain('session/set_config_option')
    }, slow)
    await s.rescript({})
    process.kill(await adapterPid(s.f), 'SIGKILL')
    expect((await changed).options.model!.current).toBe('fake-small')
    expect(await s.ended()).toEqual([notice('adapter_exited'), end('interrupted')])
    await s.expectWorks()
  })

  it('and the session is closed: that waits for the cleanup', async () => {
    const orphan: Step = { do: 'spawn_orphan', pidFile: 'orphan' }
    const s = await start({ turns: [[orphan, { do: 'after_turn', steps: [exit] }]] })
    await s.prompt()
    await s.ended()
    await untilLost(s.f, s.opened[0]!)
    await s.manager.closeSession('s1')
    expect(await alive(await orphanPid(s))).toBe(false)
  })
})

describe('the CLI behind the adapter is gone', { timeout: 30_000 }, () => {
  it.each([
    [null, 'SIGKILL', 'signal SIGKILL'],
    [1, null, 'code 1'],
  ])('(exit code %s, signal %s): the turn is interrupted', async (exitCode, signal, how) => {
    const gone: Step = { do: 'cli_gone', exitCode, signal }
    const s = await start({ turns: [[say('m1', 'on it'), ...make, gone]] })
    await s.prompt()
    const records = await s.ended()
    // 记下结束的时候，留下的命令已经没了
    expect(await alive(await orphanPid(s))).toBe(false)
    const message = `agent CLI exited (${how})`
    expect(records).toEqual([
      text('on it'),
      { kind: 'notice', body: { code: 'adapter_exited', message } },
      end('interrupted'),
    ])
    expect(s.logs.filter(({ level }) => level !== 'info')).toEqual([
      {
        level: 'warn',
        message: 'adapter exited',
        fields: { sessionId: 's1', code: 'adapter_exited', reason: message },
      },
    ])
    await s.expectWorks()
  })
})

describe('a session that is open in another program', { timeout: 30_000 }, () => {
  it('takes no message and no change of an option until it is closed there', async () => {
    const s = await start()
    await s.prompt()
    await s.ended()
    await s.clock.untilArmed(IDLE_MS)
    s.clock.advance(IDLE_MS)
    await vi.waitFor(() => noAdapters(s.f), slow)
    const other = await openOn(s.f, { nativeSessionId: s.known.native! })
    const before = s.records()

    const code = 'session_in_use'
    await expect(s.prompt()).rejects.toMatchObject({ code })
    await expect(s.setOption({})).rejects.toMatchObject({ code })
    // 没有自动重试，什么都没记下
    const resumed = (await s.f.log()).filter((e) => e.method === 'session/resume')
    expect(resumed).toHaveLength(3)
    expect(s.records()).toEqual(before)
    expect(s.marks.all()).toEqual([])

    await other.close()
    expect((await s.setOption({})).options.model!.current).toBe('fake-small')
    await s.expectWorks()
  })
})

describe('a cancelled turn', { timeout: 30_000 }, () => {
  it('ends by force when the agent does not react', async () => {
    const s = await start({
      turns: [[{ do: 'ignore_cancel' }, say('m1', 'busy'), { ...ask, noWait: true }, wait]],
    })
    await s.prompt()
    await s.recorded('approval_requested')
    await s.manager.cancel('s1', 't1')
    s.clock.advance(GRACE_MS - 1)
    await expect(s.manager.prompt(s.params())).rejects.toMatchObject({ code: 'turn_in_progress' })
    expect(s.records().filter((r) => r.kind === 'turn_end')).toEqual([])
    s.clock.advance(1)
    expect(await s.ended('t1')).toEqual([text('busy'), requested, expired, end('cancelled')])
    // 记下结束的时候，适配器已经没了
    await noAdapters(s.f)
    await s.expectWorks()
  })

  it('that is closed by force leaves none of its commands', async () => {
    const s = await start({
      turns: [[{ do: 'ignore_cancel' }, ...make, { ...ask, noWait: true }, wait]],
    })
    await s.prompt()
    await s.recorded('approval_requested')
    await s.manager.cancel('s1', 't1')
    s.clock.advance(GRACE_MS)
    expect((await s.ended()).at(-1)).toEqual(end('cancelled'))
    expect(await alive(await orphanPid(s))).toBe(false)
    await s.expectWorks()
  })

  it('is not closed by force when it has ended in time', async () => {
    const s = await start({ turns: [[say('m1', 'x'), ls, wait]] })
    await s.prompt()
    await s.recorded('agent_message')
    await s.manager.cancel('s1', 't1')
    expect(await s.ended()).toEqual([text('x'), end('cancelled')])
    expect(s.clock.armed(GRACE_MS)).toBe(0)
    s.clock.advance(GRACE_MS)
    await s.expectWorks()
    expect(s.opened).toHaveLength(1)
  })

  it('stays completed when the agent finishes all the same', async () => {
    const s = await start({ turns: [[{ do: 'ignore_cancel' }, gateOn('go'), say('m1', 'done')]] })
    await s.prompt()
    await s.manager.cancel('s1', 't1')
    await touch(s, 'go')
    expect(await s.ended()).toEqual([text('done'), end('completed')])
    expect(s.clock.armed(GRACE_MS)).toBe(0)
    await s.expectWorks()
  })

  it('has to be the one that is running', async () => {
    const s = await start({ turns: [[wait]] })
    const none = { code: 'no_turn_in_progress' }
    await expect(s.manager.cancel('s1', 't1')).rejects.toMatchObject(none)
    await s.prompt()
    await expect(s.manager.cancel('s1', 'other')).rejects.toMatchObject(none)
    await expect(s.manager.cancel('s2', 't1')).rejects.toMatchObject(none)
    await s.manager.cancel('s1', 't1')
    await s.ended()
    await expect(s.manager.cancel('s1', 't1')).rejects.toMatchObject(none)
    await s.expectWorks()
  })

  it('hands nothing over when the session is still opening', async () => {
    const s = await start({ startup: 'hang' })
    const prompted = expect(s.prompt()).rejects.toMatchObject({ code: 'no_turn_in_progress' })
    await vi.waitFor(async () => expect(await s.f.log()).toHaveLength(1), slow)
    await s.manager.cancel('s1', 't1')
    await prompted
    // 不等进程收拾完
    await vi.waitFor(() => noAdapters(s.f), slow)
    expect(s.records()).toEqual([])
    expect(s.marks.all()).toEqual([])
    await s.rescript({})
    await s.expectWorks()
  })

  it('hands nothing over when it has just been opened, and the next one is not affected', async () => {
    const marking = gate()
    const reached = gate()
    const s = await start(
      {},
      {
        marks: (marks) => ({
          ...marks,
          async mark(...args) {
            reached.open()
            await marking.opened
            await marks.mark(...args)
          },
        }),
      },
    )
    const prompted = expect(s.prompt()).rejects.toMatchObject({ code: 'no_turn_in_progress' })
    await reached.opened
    await s.manager.cancel('s1', 't1')
    await prompted
    expect(s.manager.runningTurns()).toEqual([])
    marking.open()
    // 排在它后面，做完就说明它收拾好了
    await s.setOption({
      nativeSessionId: s.opened[0]!.nativeSessionId,
      option: 'effort',
      value: 'low',
    })
    expect(s.marks.all()).toEqual([])
    expect(await s.sent()).toBe(0)
    // 打开着的会话接着用，这次带来的选项照样生效
    await s.prompt({ options: { model: 'fake-small' } })
    expect(await s.ended()).toEqual([text('Done.'), end('completed')])
    expect(s.info.at(-1)!.options!.model!.current).toBe('fake-small')
    expect(s.opened).toHaveLength(1)
    await s.expectWorks()
  })
})

// 驱动自己的时限是 60 秒，比测试的长：要等它的话，测试就超时了
describe('an option change without an answer', { timeout: 30_000 }, () => {
  const silent = { silentOn: 'setOption' } as const
  const none = { code: 'no_turn_in_progress' }

  const asked = (s: Started) =>
    vi.waitFor(async () => {
      expect((await s.f.log()).map((e) => e.method)).toContain('session/set_config_option')
    }, slow)

  /** 打开着的会话，消息带来的选项不一样，先要改 */
  async function changeOfMessage() {
    const s = await start(silent)
    await s.prompt()
    await s.ended()
    const prompted = expect(s.prompt({ options: { model: 'fake-small' } })).rejects.toMatchObject(
      none,
    )
    await asked(s)
    await s.rescript({})
    return { s, prompted }
  }

  /** 会话关着，改选项卡在重开里，消息排在它后面 */
  async function messageBehindChange() {
    const s = await start()
    await s.prompt()
    await s.ended()
    await s.clock.untilArmed(IDLE_MS)
    s.clock.advance(IDLE_MS)
    await vi.waitFor(() => noAdapters(s.f), slow)
    await s.rescript(silent)
    const changed = s.setOption({})
    const prompted = expect(s.prompt()).rejects.toMatchObject(none)
    await asked(s)
    await s.rescript({})
    return { s, prompted, changed }
  }

  it('does not hold up the cancel of its message, nor the next one', async () => {
    const { s, prompted } = await changeOfMessage()
    await s.manager.cancel('s1', 't2')
    expect(s.manager.runningTurns()).toEqual([])
    // 取消返回之后就能发下一条，用的是新的适配器
    const next = s.prompt()
    await prompted
    expect(s.manager.runningTurns()).toEqual([{ sessionId: 's1', turnId: 't3' }])
    await next
    await s.ended()
    expect(s.opened).toHaveLength(2)
    expect(s.records('t2')).toEqual([])
    await s.expectWorks()
  })

  it('does not hold up closing the session: its own message', async () => {
    const { s, prompted } = await changeOfMessage()
    await s.manager.closeSession('s1')
    await noAdapters(s.f)
    await prompted
    expect(s.records('t2')).toEqual([])
    expect(s.marks.all()).toEqual([])
    await s.expectWorks()
  })

  it('does not hold up the cancel of a message behind it, and ends after a while', async () => {
    const { s, prompted, changed } = await messageBehindChange()
    await s.manager.cancel('s1', 't2')
    await prompted
    expect(s.manager.runningTurns()).toEqual([])
    // 改选项是另一件事，还在等。没有人能取消它，所以有时限
    s.clock.advance(60_000)
    await expect(changed).rejects.toMatchObject({ code: 'adapter_exited' })
    await vi.waitFor(() => noAdapters(s.f), slow)
    expect(s.records('t2')).toEqual([])
    await s.expectWorks()
  })

  it('does not hold up closing the session: a message behind it', async () => {
    const { s, prompted, changed } = await messageBehindChange()
    const refused = expect(changed).rejects.toMatchObject({ code: 'session_not_found' })
    await s.manager.closeSession('s1')
    await noAdapters(s.f)
    await Promise.all([prompted, refused])
    expect(s.records('t2')).toEqual([])
    expect(s.marks.all()).toEqual([])
    await s.expectWorks()
  })

  it('does not hold up stopping', async () => {
    const s = await start(silent)
    await s.prompt()
    await s.ended()
    const calls = [s.setOption({}), s.prompt()].map((call) =>
      expect(call).rejects.toMatchObject({ code: 'command_undelivered' }),
    )
    await asked(s)
    await s.manager.stop()
    await noAdapters(s.f)
    await Promise.all(calls)
    expect(s.records('t2')).toEqual([])
    expect(s.marks.all()).toEqual([])
  })

  it('is not affected by the cancel of a message behind it while the agent works', async () => {
    const s = await start()
    await s.prompt()
    await s.ended()
    const changed = s.setOption({})
    const prompted = expect(s.prompt()).rejects.toMatchObject(none)
    await s.manager.cancel('s1', 't2')
    await prompted
    expect((await changed).options.model!.current).toBe('fake-small')
    await s.expectWorks()
    expect(s.opened).toHaveLength(1)
    expect(await s.sent()).toBe(2)
  })

  /** 驱动等到时限了：第一个适配器改什么都这样 */
  const timesOut = () => {
    let first = true
    return (driver: AgentDriver): AgentDriver => ({
      ...driver,
      async open(input) {
        const session = await driver.open(input)
        if (first) {
          session.setOption = () => Promise.reject(new EdgeError('internal', 'no answer'))
        }
        first = false
        return session
      },
    })
  }

  it('closes the adapter when the time is up', async () => {
    const s = await start({}, { driver: timesOut() })
    await s.prompt()
    await s.ended()
    await expect(s.setOption({})).rejects.toMatchObject({ code: 'internal' })
    await vi.waitFor(() => noAdapters(s.f), slow)
    expect((await s.setOption({})).options.model!.current).toBe('fake-small')
    expect(s.opened).toHaveLength(2)
    await s.expectWorks()
  })

  it('lets a running turn go on when the time is up', async () => {
    const s = await start({ turns: [[gateOn('go'), say('m1', 'x')]] }, { driver: timesOut() })
    await s.prompt()
    await expect(s.setOption({})).rejects.toMatchObject({ code: 'internal' })
    await touch(s, 'go')
    expect(await s.ended()).toEqual([text('x'), end('completed')])
    await s.expectWorks()
    expect(s.opened).toHaveLength(1)
  })
})

describe('an adapter that cannot be closed', { timeout: 30_000 }, () => {
  /** 第一个会话关不掉，事件流也不会断 */
  const stubborn = (turn: Parameters<typeof stubDriver>[0]) => () => {
    const driver = stubDriver(turn)
    let first = true
    return {
      ...driver,
      async open(input) {
        const session = await driver.open(input)
        if (first) session.close = () => Promise.reject(new Error('secret'))
        first = false
        return session
      },
    } satisfies AgentDriver
  }
  const failure = {
    level: 'warn',
    message: 'adapter not closed',
    fields: { sessionId: 's1', code: 'internal' },
  }

  it('does not keep a cancelled turn from ending', async () => {
    // 不理会取消
    const s = await start({}, { driver: stubborn((session) => (session.cancel = () => {})) })
    await s.prompt()
    await s.manager.cancel('s1', 't1')
    s.clock.advance(GRACE_MS)
    expect(await s.ended()).toEqual([end('cancelled')])
    expect(s.logs).toContainEqual(failure)
    expect(JSON.stringify(s.logs)).not.toContain('secret')
    // 不再管它，换一个新的
    await s.prompt()
    expect(s.opened).toHaveLength(2)
  })

  it('does not keep the others from stopping', async () => {
    const s = await start({}, { driver: stubborn(() => {}) })
    await s.prompt()
    await s.manager.prompt(s.params({ sessionId: 's2', turnId: 'o1', nativeSessionId: null }))
    await s.manager.stop()
    expect(await s.ended('t1')).toEqual([end('interrupted')])
    expect(s.spool.pending('s2')).toMatchObject([{ body: { reason: 'interrupted' } }])
    expect(s.logs.filter(({ message }) => message === failure.message)).toEqual([failure])
    expect(s.marks.all()).toEqual([])
  })
})

describe('an event that cannot be handled', { timeout: 30_000 }, () => {
  /** 编号不是文字，处理到它就抛出错误 */
  const bad = { type: 'message_delta', messageId: 1, text: 'secret' } as unknown as DriverEvent
  const done: DriverEvent = { type: 'turn_end', reason: 'completed' }
  const failure = {
    level: 'warn',
    message: 'event not handled',
    fields: { sessionId: 's1', code: 'internal' },
  }

  /** 第一条消息演 `first`，后面的都正常完成。记下关掉过几个会话 */
  function scripted(first: (session: DriverSession, push: (event: DriverEvent) => void) => void) {
    const state = { closed: 0 }
    let turns = 0
    const base = stubDriver((session) => {
      const push = (event: DriverEvent) => session.push(event)
      if (turns++ === 0) first(session, push)
      else push(done)
    })
    const driver: AgentDriver = {
      ...base,
      async open(input) {
        const session = await base.open(input)
        const close = session.close.bind(session)
        session.close = () => {
          state.closed++
          return close()
        }
        return session
      },
    }
    return { state, driver: () => driver }
  }

  it('ends its turn like a lost adapter, and leaves the other sessions alone', async () => {
    const { state, driver } = scripted((_, push) => {
      push({ type: 'message_delta', messageId: 'm1', text: 'half' })
      push({
        ...{ type: 'approval_requested', approvalNativeId: 'a1', toolKind: 'execute' },
        ...{ title: 'May I?', detail: {}, options: [] },
      })
      push(bad)
      // 之后的都不算数了
      push(done)
    })
    let other: (() => void) | undefined
    const s = await start(
      {},
      {
        driver: () => ({
          ...driver(),
          open: (input) =>
            input.nativeSessionId === 'other'
              ? stubDriver((session) => (other = () => session.push(done))).open(input)
              : driver().open(input),
        }),
      },
    )
    const second = { sessionId: 's2', turnId: 'o1', nativeSessionId: 'other' }
    await s.manager.prompt(s.params(second))
    await s.prompt({ turnId: 't1' })
    const all = await s.ended('t1')
    expect(all.filter((r) => r.kind !== 'approval_requested')).toEqual([
      text('half'),
      expired,
      notice('adapter_exited'),
      end('interrupted'),
    ])
    expect(state.closed).toBe(1)
    expect(s.logs.filter(({ level }) => level === 'warn')).toEqual([failure])
    expect(JSON.stringify(s.logs)).not.toContain('secret')

    expect(s.manager.runningTurns()).toEqual([{ sessionId: 's2', turnId: 'o1' }])
    other!()
    await vi.waitFor(() => expect(s.spool.pending('s2')).toHaveLength(1), slow)
    expect(s.spool.pending('s2')).toMatchObject([{ body: { reason: 'completed' } }])
    await s.prompt({ turnId: 't2' })
    expect(await s.ended('t2')).toEqual([end('completed')])
  })

  it('without a turn: closes the adapter, the next message opens another', async () => {
    const title = { type: 'title_changed', title: 1 } as unknown as DriverEvent
    const { state, driver } = scripted((_, push) => {
      push(done)
      push(title)
    })
    const s = await start({}, { driver })
    await s.prompt()
    await vi.waitFor(() => expect(s.logs).toContainEqual(failure), slow)
    expect(await s.ended()).toEqual([end('completed')])
    await s.expectWorks()
    expect(state.closed).toBe(1)
    expect(s.opened).toHaveLength(2)
  })

  it('or cannot even be read: ends its turn the same way', async () => {
    const handedOver = gate()
    const { state, driver } = scripted(() => handedOver.open())
    async function* breaking(): AsyncGenerator<DriverEvent> {
      await handedOver.opened
      yield { type: 'message_delta', messageId: 'm1', text: 'half' }
      throw new Error('secret')
    }
    let first = true
    const s = await start(
      {},
      {
        driver: () => ({
          ...driver(),
          async open(input) {
            const session = await driver().open(input)
            if (!first) return session
            first = false
            return { ...session, events: breaking() }
          },
        }),
      },
    )
    await s.prompt()
    expect(await s.ended()).toEqual([text('half'), notice('adapter_exited'), end('interrupted')])
    expect(s.logs).toContainEqual(failure)
    expect(JSON.stringify(s.logs)).not.toContain('secret')
    expect(state.closed).toBe(1)
    await s.expectWorks()
  })
})

describe('a record that cannot be stored', { timeout: 30_000 }, () => {
  it('because the spool is full: the turn is cancelled, with a notice', async () => {
    const s = await start(
      { turns: [[say('m1', 'x'.repeat(200)), ls, say('m2', 'lost'), ls, say('m3', 'lost'), wait]] },
      { limitBytes: 200 },
    )
    await s.prompt()
    expect(await s.ended()).toEqual([text('x'.repeat(200)), notice('spool_full'), end('cancelled')])
    expect((await s.f.log()).map((e) => e.method)).toContain('session/cancel')
    // 中心确认之后又有地方了
    await s.spool.ack('s1', 3)
    await s.prompt()
    expect(await s.ended()).toEqual([text('Done.'), end('completed')])
  })

  it('because the spool is full, when the agent is done already', async () => {
    const s = await start(
      { turns: [[say('m1', 'x'.repeat(200)), ls, say('m2', 'lost')]] },
      {
        limitBytes: 200,
      },
    )
    await s.prompt()
    const all = await s.ended()
    // 结束和写不进去哪个先到都行，但一定说明了少了东西
    expect(all.slice(0, 2)).toEqual([text('x'.repeat(200)), notice('spool_full')])
    expect(all).toHaveLength(3)
    await s.spool.ack('s1', 3)
    await s.prompt()
    await s.ended()
  })

  it('because the disk fails: ends the turn once the disk works again', async () => {
    const s = await start({
      turns: [[say('m1', 'before'), ls, gateOn('go'), say('m2', 'after'), ask, wait]],
    })
    await s.prompt()
    await s.recorded('agent_message')
    const repair = await breakDir(s.spoolDir)
    await touch(s, 'go')
    await s.clock.untilArmed(RETRY_MS)
    const broken = { code: 'storage_error' }
    await expect(s.manager.prompt(s.params())).rejects.toMatchObject(broken)
    // agent 那边已经停下
    await vi.waitFor(async () => {
      expect((await s.f.log()).map((e) => e.method)).toContain('session/cancel')
    }, slow)
    s.clock.advance(RETRY_MS)
    await s.clock.untilArmed(RETRY_MS)
    await expect(s.manager.prompt(s.params())).rejects.toMatchObject(broken)
    // 试了不止一次，日志只说一次
    expect(s.logs.filter((l) => l.message === 'record not stored')).toHaveLength(1)
    // 停不停得下来要看磁盘，不能说取消好了
    await expect(s.manager.cancel('s1', 't1')).rejects.toMatchObject(broken)
    expect(s.manager.runningTurns()).toEqual([{ sessionId: 's1', turnId: 't1' }])

    await repair()
    s.clock.advance(RETRY_MS)
    // 停下之前问过的审批，记不记得上看先后；ended 查过它不会开着
    const all = (await s.ended('t1')).filter((r) => !r.kind.startsWith('approval'))
    expect(all).toEqual([text('before'), text('after'), notice('storage_error'), end('cancelled')])
    await s.expectWorks()
  })

  it('because the disk fails at the very end: keeps how the turn ended', async () => {
    let broken = true
    const s = await start(
      {},
      { records: failing((r) => (broken && r.kind === 'turn_end' ? 'storage_error' : undefined)) },
    )
    await s.prompt()
    await s.clock.untilArmed(RETRY_MS)
    await expect(s.manager.cancel('s1', 't1')).rejects.toMatchObject({ code: 'storage_error' })
    broken = false
    s.clock.advance(RETRY_MS)
    expect(await s.ended()).toEqual([text('Done.'), end('completed')])
    await expect(s.manager.cancel('s1', 't1')).rejects.toMatchObject({
      code: 'no_turn_in_progress',
    })
    await s.expectWorks()
  })

  it.each(['storage_error', 'spool_full', 'internal'] as const)(
    'and is an approval (%s): the turn does not wait for an answer',
    async (code) => {
      let broken = true
      const s = await start(
        { turns: [[say('m1', 'x'), ask, say('m2', 'never')]] },
        {
          records: failing((r) => (broken && r.kind === 'approval_requested' ? code : undefined)),
        },
      )
      await s.prompt()
      expect(await s.ended()).toEqual([text('x'), notice(code), end('cancelled')])
      broken = false
      await s.expectWorks()
    },
  )

  it('and is the answer to an approval: the turn is cancelled', async () => {
    let broken = true
    const s = await start(
      { turns: [[ask, wait]] },
      {
        records: failing((r) =>
          broken && r.kind === 'approval_resolved' ? 'storage_error' : undefined,
        ),
      },
    )
    await s.prompt()
    const { approvalId } = (await s.recorded('approval_requested')).body
    await s.manager.answerApproval('s1', approvalId, 'yes')
    await s.clock.untilArmed(RETRY_MS)
    broken = false
    s.clock.advance(RETRY_MS)
    expect(await s.ended()).toEqual([
      requested,
      { kind: 'approval_resolved', body: { approvalId, outcome: 'answered', optionId: 'yes' } },
      notice('storage_error'),
      end('cancelled'),
    ])
    await s.expectWorks()
  })

  it('and is an approval that the mark does not know: the turn does not wait either', async () => {
    let broken = true
    const s = await start(
      { turns: [[say('m1', 'x'), ask, say('m2', 'never')]] },
      {
        marks: (marks) => ({
          ...marks,
          addApproval: (...args) =>
            broken
              ? Promise.reject(new EdgeError('storage_error', 'no'))
              : marks.addApproval(...args),
        }),
      },
    )
    await s.prompt()
    // 恢复时不会知道有这个审批，所以不能让人看到它
    expect(await s.ended()).toEqual([text('x'), notice('storage_error'), end('cancelled')])
    broken = false
    await s.expectWorks()
  })

  it('and is a message that the mark does not know: is not written before the mark', async () => {
    let broken = true
    const tool: Step = { do: 'tool', id: 't1', kind: 'execute', titles: ['ls'] }
    const s = await start(
      { turns: [[say('m1', 'x'), say('m2', 'y'), tool, { do: 'wait' }]] },
      {
        marks: (marks) => ({
          ...marks,
          addNativeId: (...args) =>
            broken && args[1] === 'm2'
              ? Promise.reject(new EdgeError('storage_error', 'no'))
              : marks.addNativeId(...args),
        }),
      },
    )
    await s.prompt()
    await s.clock.untilArmed(RETRY_MS)
    // 不然恢复时不知道记过它，后面的几段就会用上它的编号
    expect(s.records().map(({ kind, body }) => ({ kind, body }))).toEqual([text('x')])
    broken = false
    s.clock.advance(RETRY_MS)
    const all = [text('x'), text('y'), notice('storage_error'), end('cancelled')]
    expect(await s.ended()).toEqual(all)
    await s.expectWorks()
  })

  it('and is the end of the turn: is written again with the reason only', async () => {
    const s = await start(
      {},
      {
        records: failing((r) =>
          r.kind === 'turn_end' && Object.keys(r.body).length > 1 ? 'internal' : undefined,
        ),
      },
    )
    await s.prompt()
    expect(await s.ended()).toEqual([
      text('Done.'),
      { kind: 'turn_end', body: { reason: 'completed' } },
    ])
    await s.expectWorks()
  })

  it('and is an answer that breaks the protocol: the approval expires', async () => {
    const s = await start(
      { turns: [[ask]] },
      {
        records: failing((r) =>
          r.kind === 'approval_resolved' && r.body.optionId !== undefined ? 'internal' : undefined,
        ),
      },
    )
    await s.prompt()
    const { approvalId } = (await s.recorded('approval_requested')).body
    await s.manager.answerApproval('s1', approvalId, 'yes')
    expect(await s.ended()).toEqual([requested, expired, end('completed')])
    await s.expectWorks()
  })

  it('and breaks the protocol: is left out, the turn goes on', async () => {
    const s = await start(
      { turns: [[say('m1', 'secret'), ls, say('m2', 'fine')]] },
      {
        records: failing((r) =>
          r.kind === 'agent_message' && r.nativeId === 'm1' ? 'internal' : undefined,
        ),
      },
    )
    await s.prompt()
    expect(await s.ended()).toEqual([text('fine'), end('completed')])
    expect(s.logs).toContainEqual({
      level: 'warn',
      message: 'record not stored',
      fields: { sessionId: 's1', turnId: 't1', kind: 'agent_message', code: 'internal' },
    })
    expect(JSON.stringify(s.logs)).not.toContain('secret')
    await s.expectWorks()
  })

  it('does not hold up stopping, and leaves the mark for the next start', async () => {
    const s = await start({ turns: [[ask, wait]] })
    await s.prompt()
    await s.recorded('approval_requested')
    const repair = await breakDir(s.spoolDir)
    await s.manager.stop()
    await noAdapters(s.f)
    await repair()
    expect(s.records().map((r) => r.kind)).toEqual(['approval_requested'])
    expect(s.marks.all()).toMatchObject([{ turnId: 't1' }])
    expect(s.clock.armed(RETRY_MS)).toBe(0)
  })

  it('is tried once more when stopping', async () => {
    const s = await start({ turns: [[gateOn('go'), say('m1', 'x'), ls, wait]] })
    await s.prompt()
    const repair = await breakDir(s.spoolDir)
    await touch(s, 'go')
    await s.clock.untilArmed(RETRY_MS)
    await repair()
    await s.manager.stop()
    const [message, , last] = await s.ended()
    expect(message).toEqual(text('x'))
    expect(last!.kind).toBe('turn_end')
    expect(s.marks.all()).toEqual([])
  })
})

describe('a mark that cannot be cleared', { timeout: 30_000 }, () => {
  it('is tried again, and does not hold up the next message', async () => {
    let failures = 2
    const s = await start(
      {},
      {
        marks: (marks) => ({
          ...marks,
          clear: (sessionId) =>
            failures-- > 0
              ? Promise.reject(new EdgeError('storage_error', 'no'))
              : marks.clear(sessionId),
        }),
      },
    )
    await s.prompt()
    await s.ended()
    await s.clock.untilArmed(RETRY_MS)
    s.clock.advance(RETRY_MS)
    await s.clock.untilArmed(RETRY_MS)
    expect(s.marks.all()).toHaveLength(1)
    s.clock.advance(RETRY_MS)
    await vi.waitFor(() => expect(s.marks.all()).toEqual([]), slow)

    failures = 1
    await s.prompt()
    await s.ended()
    await s.clock.untilArmed(RETRY_MS)
    // 新回合的标记盖掉旧的，之后不会被旧回合的重试清掉
    await s.prompt()
    expect(s.clock.armed(RETRY_MS)).toBe(0)
    await s.ended()
    await s.expectWorks()
  })
})

describe('a mark on a broken disk', { timeout: 30_000 }, () => {
  /** 标记的目录坏了：`broken` 时写和清都失败 */
  async function withMarks() {
    const disk = { broken: false }
    const check = () =>
      disk.broken ? Promise.reject(new EdgeError('storage_error', 'no')) : Promise.resolve()
    const s = await start(
      {},
      {
        marks: (marks) => ({
          ...marks,
          mark: (...args) => check().then(() => marks.mark(...args)),
          clear: (...args) => check().then(() => marks.clear(...args)),
        }),
      },
    )
    return { s, disk }
  }
  const broken = { code: 'storage_error' }

  it('is still cleared once the disk works again', async () => {
    const { s, disk } = await withMarks()
    await s.prompt()
    disk.broken = true
    await s.ended()
    await s.clock.untilArmed(RETRY_MS)
    await expect(s.prompt()).rejects.toMatchObject(broken)
    await s.clock.untilArmed(RETRY_MS)
    expect(s.marks.all()).toHaveLength(1)
    disk.broken = false
    s.clock.advance(RETRY_MS)
    await vi.waitFor(() => expect(s.marks.all()).toEqual([]), slow)
    expect(s.clock.armed(RETRY_MS)).toBe(0)
    await s.expectWorks()
  })

  it('is still cleared after the session was closed', async () => {
    const { s, disk } = await withMarks()
    await s.prompt()
    await s.ended()
    await s.prompt()
    disk.broken = true
    await expect(s.manager.closeSession('s1')).rejects.toMatchObject(broken)
    await noAdapters(s.f)
    await s.clock.untilArmed(RETRY_MS)
    disk.broken = false
    s.clock.advance(RETRY_MS)
    await vi.waitFor(() => expect(s.marks.all()).toEqual([]), slow)
    await s.manager.closeSession('s1')
  })

  it.each([true, false])('is tried once more when stopping (disk broken: %s)', async (still) => {
    const { s, disk } = await withMarks()
    await s.prompt()
    disk.broken = true
    await s.ended()
    await s.clock.untilArmed(RETRY_MS)
    disk.broken = still
    await s.manager.stop()
    expect(s.marks.all()).toHaveLength(still ? 1 : 0)
    expect(s.clock.armed(RETRY_MS)).toBe(0)
  })

  it('is left to the next start when a session is closed after the stop', async () => {
    const { s, disk } = await withMarks()
    await s.prompt()
    disk.broken = true
    await s.ended()
    await s.manager.stop()
    // 不拒绝的话又会开始重试，再也没有人停得了它
    const closing = s.manager.closeSession('s1')
    await expect(closing).rejects.toMatchObject({ code: 'command_undelivered' })
    expect(s.clock.armed(RETRY_MS)).toBe(0)
  })
})

describe('closing a session', { timeout: 30_000 }, () => {
  it('during a turn: no more records, no process, no mark', async () => {
    const s = await start({ turns: [[say('m1', 'x'), ask, wait]] })
    await s.prompt()
    await s.recorded('approval_requested')
    const { approvalId } = (await s.recorded('approval_requested')).body
    await s.manager.closeSession('s1')
    await noAdapters(s.f)
    expect(s.marks.all()).toEqual([])
    expect(s.manager.runningTurns()).toEqual([])
    expect(s.records().map((r) => r.kind)).toEqual(['agent_message', 'approval_requested'])
    await expect(s.manager.answerApproval('s1', approvalId, 'yes')).rejects.toMatchObject({
      code: 'approval_not_pending',
    })
    await s.spool.drop('s1')
    // 会话已经删掉了，再来就是新的
    s.known.native = null
    await s.rescript({})
    await s.expectWorks()
  })

  it('during a turn, and a message that comes right after', async () => {
    const s = await start({ turns: [[wait]] })
    await s.prompt()
    const closing = s.manager.closeSession('s1')
    const native = s.known.native
    await s.rescript({})
    await s.expectWorks()
    await closing
    // 排在关掉之后，用的是新的进程；它的标记没有被清错，会话也还管着
    expect(s.opened).toHaveLength(2)
    expect(s.known.native).toBe(native)
    expect(s.records('t1')).toEqual([])
    await s.manager.closeSession('s1')
    await noAdapters(s.f)
  })

  it('that is known only by its mark, from before a restart: clears the mark', async () => {
    const s = await start()
    const { sessionId, turnId, lastSeq, options } = s.params()
    const rest = { agent: 'codex' as const, cwd: s.f.dir, promptHash: hashPrompt('go') }
    const mark = { turnId, lastSeq, options, nativeSessionId: 'n1', ...rest }
    await s.marks.mark(sessionId, mark)
    await s.marks.mark('s2', mark)
    await s.manager.closeSession(sessionId)
    // 清掉了，下次启动不会再把删掉的会话打开；别人的不动
    const reopened = await openRunningTurns(s.marksDir)
    expect(reopened.all()).toMatchObject([{ sessionId: 's2' }])

    const repair = await breakDir(s.marksDir)
    await expect(s.manager.closeSession('s2')).rejects.toMatchObject({ code: 'storage_error' })
    // 没有这个会话，也没有标记：没有要做的事
    await s.manager.closeSession('s3')
    await repair()
    await s.manager.closeSession('s2')
    expect(s.marks.all()).toEqual([])
    expect(await s.f.log()).toEqual([])
  })

  it('while it is opening: hands nothing over', async () => {
    const s = await start({ startup: 'hang' })
    const prompted = expect(s.prompt()).rejects.toMatchObject({ code: 'no_turn_in_progress' })
    await vi.waitFor(async () => expect(await s.f.log()).toHaveLength(1), slow)
    await s.manager.closeSession('s1')
    await prompted
    await noAdapters(s.f)
    expect(s.records()).toEqual([])
    expect(s.marks.all()).toEqual([])
  })

  it('while the end waits for the disk: gives it up', async () => {
    const s = await start({ turns: [[gateOn('go'), say('m1', 'x'), ls, wait]] })
    await s.prompt()
    const repair = await breakDir(s.spoolDir)
    await touch(s, 'go')
    await s.clock.untilArmed(RETRY_MS)
    await s.manager.closeSession('s1')
    expect(s.clock.armed(RETRY_MS)).toBe(0)
    expect(s.marks.all()).toEqual([])
    await repair()
    expect(s.records()).toEqual([])
    // 会话已经删掉了，再来就是新的
    s.known.native = null
    await s.rescript({})
    await s.expectWorks()
  })
})

it('上一轮标记未清掉时拒绝接活，但保留原定重试并核对原回合', async () => {
  let fail = true
  const cleared: (string | undefined)[] = []
  const s = await start(
    {},
    {
      marks: (marks) => ({
        ...marks,
        clear: async (id, turn) => {
          cleared.push(turn)
          if (fail) throw new EdgeError('storage_error', 'no')
          await marks.clear(id, turn)
        },
      }),
    },
  )
  await s.prompt()
  await s.ended()
  await s.clock.untilArmed(RETRY_MS)
  await expect(
    s.manager.prompt({ ...s.params(), trackTools: true }, undefined, 'cmd_t2'),
  ).rejects.toMatchObject({
    code: 'storage_error',
  })
  expect(s.clock.armed(RETRY_MS)).toBe(1)
  fail = false
  s.clock.advance(RETRY_MS)
  await vi.waitFor(() => expect(s.marks.all()).toEqual([]), slow)
  expect(cleared).toEqual(['t1', 't1'])
})
