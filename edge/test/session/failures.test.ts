import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import type { ErrorCode } from '@nerveagents/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EdgeError } from '../../src/errors.js'
import type { RecordSink } from '../../src/session/session-manager.js'
import type { NewRecord } from '../../src/store/spool.js'
import { alive } from '../driver/helpers.js'
import type { Step } from '../fake-agent/scenario.js'
import { breakDir, gate } from '../store/helpers.js'
import {
  adapterPid,
  cleanup,
  GRACE_MS,
  noAdapters,
  RETRY_MS,
  slow,
  start,
  untilLost,
  type Started,
} from './helpers.js'

afterEach(cleanup)

const say = (id: string, ...parts: string[]): Step => ({ do: 'message', id, parts })
const ls: Step = { do: 'tool', id: 'c1', kind: 'execute', titles: ['ls'], status: 'completed' }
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

  it('after a cancel, before it was closed by force', async () => {
    const s = await start({ turns: [[{ do: 'ignore_cancel' }, gateOn('go'), exit]] })
    await s.prompt()
    await s.manager.cancel('s1', 't1')
    await touch(s, 'go')
    // 是它自己退出的，照实记
    expect(await s.ended()).toEqual([notice('adapter_exited'), end('interrupted')])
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
    await noAdapters(s.f)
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
    marking.open()
    await prompted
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
    // 还没写成结尾，取消不报错
    await s.manager.cancel('s1', 't1')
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
    broken = false
    s.clock.advance(RETRY_MS)
    expect(await s.ended()).toEqual([text('Done.'), end('completed')])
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
