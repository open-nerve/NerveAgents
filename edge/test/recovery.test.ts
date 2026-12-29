import { copyFile, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Command, ErrorCode } from '@nerveagents/protocol'
import { checkDir } from '../src/checkdir.js'
import type { AgentDriver, DriverSession } from '../src/driver/types.js'
import { EdgeError } from '../src/errors.js'
import { recover } from '../src/recovery.js'
import { openCommandStore } from '../src/store/commands.js'
import { hashPrompt, openRunningTurns, type RunningTurn } from '../src/store/running-turns.js'
import { openSpool } from '../src/store/spool.js'
import {
  cleanup as endAgents,
  driverOf,
  expectNoAdapters,
  fake,
  methodsSeen,
  openOn,
  type Fake,
} from './driver/helpers.js'
import {
  buildProgram,
  configOf,
  endPrograms,
  gate,
  NEVER,
  openDesk,
  patient,
  readJson,
  say,
  startProgram,
  stateDir,
  talk,
  writeHome,
} from './edge-helpers.js'
import type { Scenario, Step } from './fake-agent/scenario.js'
import { cleanup as closeCenters, memoryLog } from './link/helpers.js'
import { manualClock, start } from './session/helpers.js'
import * as sessionHelpers from './session/helpers.js'
import { cleanup as removeDirs, ioError, tempDir } from './store/helpers.js'

afterEach(async () => {
  await endPrograms()
  await closeCenters()
  await sessionHelpers.cleanup()
  await endAgents()
  await removeDirs()
})

const run: Step = {
  do: 'tool',
  id: 'tool-1',
  kind: 'execute',
  titles: ['make'],
  command: { command: 'make', cwd: '/x' },
}

const list: Step = { do: 'tool', id: 'tool-0', kind: 'read', titles: ['ls'], status: 'completed' }

type Update = Record<string, unknown>

/** 假 agent 存下的历史 */
async function historyFile(f: Fake): Promise<string> {
  const dir = join(f.env.FAKE_AGENT_STATE!, 'sessions')
  const [name, ...others] = await readdir(dir)
  expect(others).toEqual([])
  return join(dir, name!)
}

// ---- 前一个程序真的被杀掉 ----

describe('a program that was killed', { timeout: 120_000 }, () => {
  let top: string
  let cli: string
  beforeAll(async () => {
    top = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-recovery-')))
    cli = await buildProgram(top)
  }, 60_000)
  afterAll(() => rm(top, { recursive: true }))

  /** 第一个程序在 `turn` 做到一半的时候 */
  async function begin(...turn: Step[]) {
    const f = await fake({ turns: [turn, [say('next', 'Fine.')]] })
    const desk = await openDesk()
    const config = configOf(f, desk.url)
    await writeHome(config)
    const first = startProgram(cli, config.home)
    const peer = await desk.serve()
    peer.send({ type: 'watch', sessionId: 's1', on: true })
    const commandId = desk.prompt(peer, f)
    return { f, desk, config, first, peer, commandId, mark: stateDir(config, 'turns', 's1.json') }
  }
  type Begun = Awaited<ReturnType<typeof begin>>

  /** 再起一个，等它把第一个回合收了尾，再发一条消息：正常完成 */
  async function again({ f, desk, config, commandId }: Begun) {
    const before = desk.raw().length
    const program = startProgram(cli, config.home)
    const peer = await desk.serve(commandId)
    await vi.waitFor(() => {
      expect(desk.raw().slice(before).at(-1)).toMatchObject({ kind: 'turn_end', turnId: 't1' })
    }, patient)
    const kept = desk.kept()
    const ids = desk.raw().flatMap((r) => (r.kind === 'agent_message' ? [r.nativeId] : []))
    expect(new Set(ids).size).toBe(ids.length)

    const result = desk.results(commandId).at(-1)
    expect(result).toMatchObject({ ok: true })
    const nativeSessionId = result!.result!.nativeSessionId as string
    desk.prompt(peer, f, { turnId: 't2', text: 'next', nativeSessionId })
    await desk.recorded('turn_end', 't2')
    expect(desk.kept().slice(kept.length)).toEqual([
      { turnId: 't2', kind: 'agent_message', body: { text: 'Fine.' } },
      { turnId: 't2', kind: 'turn_end', body: expect.objectContaining({ reason: 'completed' }) },
    ])
    // 被打断的没有自己接着做
    expect((await methodsSeen(f)).filter((method) => method === 'session/prompt')).toHaveLength(2)
    program.child.kill('SIGTERM')
    expect(await program.exited).toEqual([0, null])
    await expectNoAdapters(f)
    return kept
  }

  const message = (text: string) => ({ turnId: 't1', kind: 'agent_message', body: { text } })
  const interrupted = { turnId: 't1', kind: 'turn_end', body: { reason: 'interrupted' } }

  /** 等到标记里记下了 m1：之后重启，不能再写一次 */
  const noted = (s: Begun) =>
    vi.waitFor(async () => {
      expect((await readJson(s.mark)).nativeIds).toEqual(['m1'])
    }, patient)
  const seenLive = (s: Begun, text: string) =>
    vi.waitFor(() => {
      const live = s.peer.received.filter((m) => m.type === 'live')
      expect(JSON.stringify(live)).toContain(text)
    }, patient)

  /** 最后一句在 agent 那里说完了，程序还没读到就被杀了 */
  async function killedBeforeReading(): Promise<Begun> {
    const found = say('m2', 'Found it.')
    const s = await begin(say('m1', 'Looking.'), list, gate('more'), found, run, NEVER)
    await noted(s)
    s.first.child.kill('SIGSTOP')
    await writeFile(join(s.f.dir, 'more'), '')
    await vi.waitFor(async () => {
      expect(await readFile(await historyFile(s.f), 'utf8')).toContain('Found it.')
    }, patient)
    s.first.child.kill('SIGKILL')
    return s
  }

  it('in the middle of a text: that is lost, what was said before is there once', async () => {
    const s = await begin(say('m1', 'Looking.'), say('m2', 'I have fou'), NEVER)
    await seenLive(s, 'I have fou')
    await noted(s)
    s.first.child.kill('SIGKILL')
    expect(await again(s)).toEqual([message('Looking.'), interrupted])
  })

  it('while a command runs', async () => {
    const s = await begin(say('m1', 'Looking.'), run, NEVER)
    await seenLive(s, 'activity')
    await noted(s)
    s.first.child.kill('SIGKILL')
    expect(await again(s)).toEqual([message('Looking.'), interrupted])
  })

  it('while an approval waits: nobody can answer it any more', async () => {
    const s = await begin(say('m1', 'May I?'), run, { do: 'permission', toolId: 'tool-1' })
    const request = await s.desk.recorded('approval_requested')
    s.first.child.kill('SIGKILL')
    const { approvalId } = request.body as { approvalId: string }
    expect(await again(s)).toEqual([
      message('May I?'),
      { turnId: 't1', kind: 'approval_requested', body: request.body },
      { turnId: 't1', kind: 'approval_resolved', body: { approvalId, outcome: 'expired' } },
      interrupted,
    ])
  })

  it('right after the message was handed over', async () => {
    const s = await begin(NEVER)
    await vi.waitFor(async () => {
      expect(await methodsSeen(s.f)).toContain('session/prompt')
    }, patient)
    s.first.child.kill('SIGKILL')
    expect(await again(s)).toEqual([interrupted])
  })

  it('after the last message was said, before it was stored', async () => {
    const s = await killedBeforeReading()
    expect(await again(s)).toEqual([message('Looking.'), message('Found it.'), interrupted])
  })

  it('after the end was stored, before the mark was cleared', async () => {
    const s = await begin(say('m1', 'Looking.'), list, gate('more'))
    await noted(s)
    await copyFile(s.mark, `${s.mark}.kept`)
    await writeFile(join(s.f.dir, 'more'), '')
    await s.desk.recorded('turn_end')
    s.first.child.kill('SIGKILL')
    await s.first.exited
    await copyFile(`${s.mark}.kept`, s.mark)
    expect(await again(s)).toEqual([
      message('Looking.'),
      { ...interrupted, body: expect.objectContaining({ reason: 'completed' }) as object },
    ])
  })

  it('and once more in the middle of the recovery', async () => {
    const s = await killedBeforeReading()
    await s.first.exited
    await expectNoAdapters(s.f)
    const path = s.f.env.FAKE_AGENT_SCENARIO!
    const scenario = await readFile(path, 'utf8')
    await writeFile(path, JSON.stringify({ ...JSON.parse(scenario), replayGapMs: 60_000 }))
    const second = startProgram(cli, s.config.home)
    await vi.waitFor(async () => {
      expect(await methodsSeen(s.f)).toContain('session/load')
    }, patient)
    second.child.kill('SIGKILL')
    await writeFile(path, scenario)
    expect(await again(s)).toEqual([message('Looking.'), message('Found it.'), interrupted])
  })
})

// ---- 直接对着存储和假 agent ----

const refused = (code: ErrorCode) => new EdgeError(code, `the reason of ${code}`)

/** 本机的三个存储和手动走的时钟。都能直接改 */
async function machine() {
  const spoolDir = await tempDir()
  const spool = await openSpool(spoolDir)
  const runningTurns = await openRunningTurns(await tempDir())
  const commandsDir = await tempDir()
  const commands = await openCommandStore(commandsDir)
  const clock = manualClock()
  const { log, lines } = memoryLog()
  return {
    ...{ spool, spoolDir, runningTurns, commands, commandsDir, clock, lines },
    deps: {
      ...{ spool, runningTurns, commands, clock, log },
      checkDir: (path: string) => Promise.resolve({ resolvedPath: path }),
    },
    /** 留下一个没有结尾的回合 */
    async mark({ sessionId = 's1', nativeIds = [], pendingApprovals = [], ...over }: Marked) {
      const { text = 'go', ...rest } = over
      const mark = { turnId: 't1', agent: 'codex' as const, cwd: '/', options: {}, lastSeq: 0 }
      await runningTurns.mark(sessionId, { ...mark, promptHash: hashPrompt(text), ...rest })
      for (const id of nativeIds) await runningTurns.addNativeId(sessionId, id)
      for (const id of pendingApprovals) await runningTurns.addApproval(sessionId, id)
    },
    /** 写下的记录，不带编号和时间 */
    written: (sessionId = 's1') =>
      spool.pending(sessionId).map((record) => {
        const { kind, body } = record
        return kind === 'agent_message' ? { kind, id: record.nativeId, body } : { kind, body }
      }),
  }
}
type Marked = Partial<Omit<RunningTurn, 'nativeSessionId'>> & {
  nativeSessionId: string
  text?: string
}

const END = { kind: 'turn_end', body: { reason: 'interrupted' } }
const said = (id: string, text: string) => ({ kind: 'agent_message', id, body: { text } })
const notice = (code: ErrorCode) => ({
  kind: 'notice',
  body: {
    code,
    message: expect.stringMatching(/^the last messages of this turn may be missing: /),
  },
})

/** 打不开会话、或者按测试说的打开的驱动 */
const stub = (openSession: AgentDriver['open']): AgentDriver => ({
  blockedCommands: [],
  detect: () => Promise.reject(new Error('not used')),
  listOptions: () => Promise.reject(new Error('not used')),
  open: openSession,
  close: () => Promise.resolve(),
})

/** 重放是空的会话 */
const empty = (close = () => Promise.resolve()): DriverSession => ({
  nativeSessionId: 'n1',
  options: { model: null, effort: null, mode: null },
  prompt: () => {},
  cancel: () => {},
  answerApproval: () => {},
  setOption: () => Promise.reject(new Error('not used')),
  events: (async function* () {})(),
  close,
})

describe('the messages of the interrupted turn', { timeout: 60_000 }, () => {
  it('are those that the mark does not name, in their order', async () => {
    const f = await fake({
      turns: [[say('m1', 'a'), say('m2', 'b'), say('m3', 'c'), say('m4', 'd')]],
    })
    const nativeSessionId = await talk(f, ['go'])
    const s = await machine()
    await s.mark({ nativeSessionId, nativeIds: ['m1', 'm3'], lastSeq: 7 })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    expect(s.written()).toEqual([said('m2', 'b'), said('m4', 'd'), END])
    // 本机什么编号也不记得了，从中心处理到的地方接着编
    expect(s.spool.pending('s1').map(({ seq, turnId }) => [seq, turnId])).toEqual([
      [8, 't1'],
      [9, 't1'],
      [10, 't1'],
    ])
    expect(s.runningTurns.all()).toEqual([])
    // 返回时进程已经没了
    await sessionHelpers.noAdapters(f)
  })

  it('are the same as if they had been recorded during the turn', async () => {
    const long = 'long \0 text 🙂'.repeat(100_000)
    const turn = [say('m\0one', 'be\0fore '), { ...run, status: 'completed' as const }]
    const s1 = await start({ turns: [[...turn, say('m\0one', 'after \ud83d'), say('m2', long)]] })
    await s1.prompt()
    await s1.recorded('turn_end')
    const { f, known } = s1
    const live = s1.records().flatMap((r) => (r.kind === 'agent_message' ? [r] : []))
    expect(live.map((r) => [r.nativeId, r.body.truncated])).toEqual([
      ['mone', undefined],
      ['mone#2', undefined],
      ['m2', true],
    ])
    await s1.manager.stop()
    // 假 agent 把编号一样的合成一段，真的适配器分段重放
    const file = await historyFile(f)
    const session = JSON.parse(await readFile(file, 'utf8')) as { history: Update[] }
    const [user, first, tool, ...others] = session.history
    const part = (text: string) => ({ ...first, content: { type: 'text', text } })
    const history = [user, part('be\0fore '), tool, part('after \ud83d'), ...others]
    await writeFile(file, JSON.stringify({ ...session, history }))

    const s = await machine()
    await s.mark({ nativeSessionId: known.native! })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    const expected = live.map((r) => ({ kind: r.kind, id: r.nativeId, body: r.body }))
    expect(s.written()).toEqual([...expected, END])

    // 只有第一段记下了
    await s.mark({ nativeSessionId: known.native!, sessionId: 's2', nativeIds: ['mone'] })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    expect(s.written('s2')).toEqual([...expected.slice(1), END])
  })

  it('are of the last of several turns with the same text', async () => {
    const f = await fake({ turns: [[say('m1', 'first')], [say('m2', 'second')], [say('m3', 'x')]] })
    const nativeSessionId = await talk(f, ['go', 'go', 'other'])
    const s = await machine()
    await s.mark({ nativeSessionId })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    expect(s.written()).toEqual([said('m2', 'second'), END])
  })

  it('do not include what the user has said in a terminal since then', async () => {
    const f = await fake({ turns: [[say('m1', 'on it')], [say('m2', 'x')], [say('m3', 'y')]] })
    const nativeSessionId = await talk(f, ['go'])
    await talk(f, ['in the', 'terminal'], nativeSessionId)
    const s = await machine()
    await s.mark({ nativeSessionId })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    expect(s.written()).toEqual([said('m1', 'on it'), END])
  })

  it('are none if the message did not reach the agent', async () => {
    const f = await fake({ turns: [[say('m1', 'x')]] })
    const nativeSessionId = await talk(f, ['earlier'])
    const s = await machine()
    await s.mark({ nativeSessionId })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    expect(s.written()).toEqual([END])
  })

  it('come before the approvals, which expire, and the end', async () => {
    const f = await fake({ turns: [[say('m1', 'x')]] })
    const nativeSessionId = await talk(f, ['go'])
    const s = await machine()
    await s.mark({ nativeSessionId, pendingApprovals: ['a1', 'a2'] })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    const expired = (approvalId: string) => ({
      kind: 'approval_resolved',
      body: { approvalId, outcome: 'expired' },
    })
    expect(s.written()).toEqual([said('m1', 'x'), expired('a1'), expired('a2'), END])
  })
})

describe('a session that cannot be opened', { timeout: 60_000 }, () => {
  it('is tried again every second while it is open elsewhere', async () => {
    const f = await fake({ turns: [[say('m1', 'x')]] })
    const nativeSessionId = await talk(f, ['go'])
    const elsewhere = await openOn(f, { nativeSessionId })
    const s = await machine()
    await s.mark({ nativeSessionId })
    const loads = async () => (await methodsSeen(f)).filter((m) => m === 'session/load').length
    const done = recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    await s.clock.untilArmed(1000)
    expect(await loads()).toBe(1)
    s.clock.advance(1000)
    await s.clock.untilArmed(1000)
    expect(await loads()).toBe(2)
    expect(s.written()).toEqual([])
    await elsewhere.close()
    s.clock.advance(1000)
    await done
    expect(s.written()).toEqual([said('m1', 'x'), END])
    expect(s.clock.pending()).toBe(0)
  })

  it('is given up after 15 seconds, and says why something may be missing', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1', pendingApprovals: ['a1'] })
    let tries = 0
    const driver = stub(() => {
      tries++
      return Promise.reject(refused('session_in_use'))
    })
    let over = false
    const done = recover({ ...s.deps, drivers: { codex: driver } }).then(() => (over = true))
    for (let second = 0; second < 15; second++) {
      await s.clock.untilArmed(1000)
      expect(over).toBe(false)
      s.clock.advance(1000)
    }
    await done
    expect(tries).toBe(16)
    expect(s.written()).toEqual([
      { kind: 'approval_resolved', body: { approvalId: 'a1', outcome: 'expired' } },
      notice('session_in_use'),
      END,
    ])
    expect(s.runningTurns.all()).toEqual([])
  })

  it.each<[string, ErrorCode, (f: Fake) => Partial<Parameters<typeof recover>[0]>]>([
    [
      'its directory is gone',
      'dir_not_found',
      (f) => ({ checkDir: () => checkDir(join(f.dir, 'gone'), [f.dir]) }),
    ],
    [
      'the adapter does not start',
      'adapter_exited',
      (f) => ({ drivers: { codex: driverOf(f, {}, { adapterCommand: [join(f.dir, 'gone')] }) } }),
    ],
    [
      'the CLI is gone',
      'agent_not_installed',
      (f) => ({ drivers: { codex: driverOf(f, {}, { cliPath: join(f.dir, 'gone') }) } }),
    ],
    ['the agent is not known here', 'agent_not_installed', () => ({ drivers: {} })],
  ])('%s: the turn ends with %s', async (_, code, over) => {
    const f = await fake({ turns: [[say('m1', 'x')]] })
    const nativeSessionId = await talk(f, ['go'])
    const s = await machine()
    await s.mark({ nativeSessionId })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) }, ...over(f) })
    expect(s.written()).toEqual([notice(code), END])
    expect(s.runningTurns.all()).toEqual([])
    await sessionHelpers.noAdapters(f)
  })

  it.each<[string, ErrorCode, Scenario]>([
    ['is not known to the agent', 'native_session_lost', {}],
    ['needs a sign-in', 'agent_not_signed_in', { auth: { state: 'unauthenticated' } }],
  ])('%s: the turn ends with %s', async (_, code, scenario) => {
    const f = await fake(scenario)
    const s = await machine()
    await s.mark({ nativeSessionId: '0123' })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    expect(s.written()).toEqual([notice(code), END])
  })

  it('does not pass on what is in an error that is not ours', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1' })
    const driver = stub(() => Promise.reject(new Error('a secret')))
    await recover({ ...s.deps, drivers: { codex: driver } })
    expect(s.written()).toEqual([notice('internal'), END])
    expect(JSON.stringify([s.written(), s.lines])).not.toContain('secret')
  })

  it('or not be closed: the turn ends all the same', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1' })
    const session = empty(() => Promise.reject(ioError('EMFILE')))
    await recover({ ...s.deps, drivers: { codex: stub(() => Promise.resolve(session)) } })
    expect(s.written()).toEqual([notice('internal'), END])
  })
})

describe('several turns', { timeout: 60_000 }, () => {
  it('are recovered at the same time, each in its own session', async () => {
    const f = await fake({ turns: [[say('m1', 'x')], [say('m2', 'y')]] })
    const s = await machine()
    const ids = ['s1', 's2', 's3', 's4', 's5', 's6']
    for (const sessionId of ids) {
      const nativeSessionId = await talk(f, ['go', sessionId])
      await s.mark({ sessionId, turnId: `turn-${sessionId}`, nativeSessionId, text: sessionId })
    }
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    for (const sessionId of ids) {
      expect(s.written(sessionId)).toEqual([said('m2', 'y'), END])
      expect(s.spool.pending(sessionId)[0]!.turnId).toBe(`turn-${sessionId}`)
    }
    expect(s.runningTurns.all()).toEqual([])
    await sessionHelpers.noAdapters(f)
  })

  it('at most four at a time, counted until the process is gone', async () => {
    const s = await machine()
    for (const n of [1, 2, 3, 4, 5, 6]) await s.mark({ sessionId: `s${n}`, nativeSessionId: 'n1' })
    let now = 0
    let most = 0
    const closing: (() => void)[] = []
    const driver = stub(() => {
      most = Math.max(most, ++now)
      return Promise.resolve(
        empty(async () => {
          await new Promise<void>((resolve) => closing.push(resolve))
          now--
        }),
      )
    })
    const done = recover({ ...s.deps, drivers: { codex: driver } })
    await vi.waitFor(() => expect(closing).toHaveLength(4))
    closing.splice(0, 1).forEach((close) => close())
    await vi.waitFor(() => expect(closing).toHaveLength(4))
    closing.splice(0).forEach((close) => close())
    await vi.waitFor(() => expect(closing).toHaveLength(1))
    closing.splice(0).forEach((close) => close())
    await done
    expect(most).toBe(4)
  })

  it('60 seconds for all together: what is not open by then ends without its last messages', async () => {
    const f = await fake({ startup: 'hang' })
    const s = await machine()
    const ids = ['s1', 's2', 's3', 's4', 's5', 's6']
    for (const sessionId of ids) await s.mark({ sessionId, nativeSessionId: 'n1' })
    let opening = 0
    const real = driverOf(f)
    const driver = stub((input) => {
      opening++
      return real.open(input)
    })
    let over = false
    const done = recover({ ...s.deps, drivers: { codex: driver } }).then(() => (over = true))
    await vi.waitFor(() => expect(opening).toBe(4))
    s.clock.advance(59_999)
    await new Promise((resolve) => setImmediate(resolve))
    expect(over).toBe(false)
    s.clock.advance(1)
    await done
    // 还没轮到的不再打开
    expect(opening).toBe(4)
    for (const id of ids) expect(s.written(id)).toEqual([notice('adapter_exited'), END])
    expect(s.runningTurns.all()).toEqual([])
    await sessionHelpers.noAdapters(f)
  })

  it('a check of the directory that hangs does not hold up the end', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1' })
    const drivers = { codex: stub(() => Promise.resolve(empty())) }
    const checkDir = () => new Promise<never>(() => {})
    const done = recover({ ...s.deps, drivers, checkDir, limitMs: 500 })
    await s.clock.untilArmed(500)
    s.clock.advance(500)
    await done
    expect(s.written()).toEqual([notice('adapter_exited'), END])
  })

  it('the reason is the other program if that has kept the session until the limit', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1' })
    const driver = stub(() => Promise.reject(refused('session_in_use')))
    const done = recover({ ...s.deps, drivers: { codex: driver }, limitMs: 2500 })
    await s.clock.untilArmed(1000)
    s.clock.advance(1000)
    await s.clock.untilArmed(1000)
    s.clock.advance(1500)
    await done
    expect(s.written()).toEqual([notice('session_in_use'), END])
  })
})

describe('a program that is asked to stop meanwhile', { timeout: 60_000 }, () => {
  const stopping = new EdgeError('command_undelivered', 'the edge program is stopping')
  const ids = ['s1', 's2', 's3', 's4', 's5', 's6']

  /** 没做完的都留着标记，什么也没有写 */
  function expectUntouched(s: Awaited<ReturnType<typeof machine>>, sessionIds: string[]) {
    expect(s.runningTurns.all().map(({ sessionId }) => sessionId)).toEqual(sessionIds)
    expect(sessionIds.flatMap((id) => s.written(id))).toEqual([])
    // 不留下定时器
    expect(s.clock.pending()).toBe(0)
  }

  it('gives up what it is opening, opens no more, and keeps the marks', async () => {
    const f = await fake({ startup: 'hang' })
    const s = await machine()
    for (const sessionId of ids) await s.mark({ sessionId, nativeSessionId: 'n1' })
    let opening = 0
    const real = driverOf(f)
    const driver = stub((input) => {
      opening++
      return real.open(input)
    })
    const stop = new AbortController()
    const done = recover({ ...s.deps, drivers: { codex: driver }, signal: stop.signal })
    await vi.waitFor(() => expect(opening).toBe(4))
    stop.abort(stopping)
    await done
    expect(opening).toBe(4)
    expectUntouched(s, ids)
    await sessionHelpers.noAdapters(f)
  })

  it('waits until a session that is open is closed', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1' })
    let close = () => {}
    const closed = new Promise<void>((resolve) => (close = resolve))
    let closing = false
    const session = empty(() => {
      closing = true
      return closed
    })
    const stop = new AbortController()
    let over = false
    const drivers = { codex: stub(() => Promise.resolve(session)) }
    const done = recover({ ...s.deps, drivers, signal: stop.signal }).then(() => (over = true))
    await vi.waitFor(() => expect(closing).toBe(true))
    stop.abort(stopping)
    await new Promise((resolve) => setImmediate(resolve))
    expect(over).toBe(false)
    close()
    await done
    expectUntouched(s, ['s1'])
  })

  it('does not wait for the next try of a session that is open elsewhere', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1' })
    const drivers = { codex: stub(() => Promise.reject(refused('session_in_use'))) }
    const stop = new AbortController()
    const done = recover({ ...s.deps, drivers, signal: stop.signal })
    await s.clock.untilArmed(1000)
    stop.abort(stopping)
    await done
    expectUntouched(s, ['s1'])
  })

  it('does not wait for a directory that hangs', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1' })
    let asked = false
    const checkDir = () => {
      asked = true
      return new Promise<never>(() => {})
    }
    const drivers = { codex: stub(() => Promise.resolve(empty())) }
    const stop = new AbortController()
    const done = recover({ ...s.deps, drivers, checkDir, signal: stop.signal })
    await vi.waitFor(() => expect(asked).toBe(true))
    stop.abort(stopping)
    await done
    expectUntouched(s, ['s1'])
  })

  it('opens nothing if it was asked before', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1' })
    let opened = false
    const driver = stub(() => {
      opened = true
      return Promise.resolve(empty())
    })
    const signal = AbortSignal.abort(stopping)
    await recover({ ...s.deps, drivers: { codex: driver }, signal })
    expect(opened).toBe(false)
    expectUntouched(s, ['s1'])
  })
})

describe('a disk that is full', () => {
  const isEnd = ({ kind }: { kind: string }) => kind === 'turn_end'

  it('keeps the mark for the next start, and does not hold up the others', async () => {
    const s = await machine()
    for (const sessionId of ['s1', 's2']) await s.mark({ sessionId, nativeSessionId: 'n1' })
    const drivers = { codex: stub(() => Promise.resolve(empty())) }
    const spool: typeof s.spool = {
      ...s.spool,
      append: (sessionId, ...rest) =>
        sessionId === 's1'
          ? Promise.reject(refused('storage_error'))
          : s.spool.append(sessionId, ...rest),
    }
    await recover({ ...s.deps, drivers, spool })
    expect(s.written('s2')).toEqual([END])
    expect(s.runningTurns.all().map(({ sessionId }) => sessionId)).toEqual(['s1'])
    expect(s.lines).toContainEqual({
      level: 'warn',
      message: 'turn not recovered',
      fields: { sessionId: 's1', turnId: 't1', code: 'storage_error' },
    })
    await recover({ ...s.deps, drivers })
    expect(s.written('s1')).toEqual([END])
    expect(s.runningTurns.all()).toEqual([])
  })

  it.each(['agent_message', 'approval_resolved', 'notice', 'turn_end'])(
    'also when it is full only for %s',
    async (kind) => {
      const f = await fake({ turns: [[say('m1', 'x')]] })
      const nativeSessionId = await talk(f, ['go'])
      const s = await machine()
      await s.mark({ nativeSessionId, pendingApprovals: ['a1'] })
      const drivers = {
        codex: kind === 'notice' ? stub(() => Promise.reject(refused('internal'))) : driverOf(f),
      }
      const spool: typeof s.spool = {
        ...s.spool,
        append: (id, record, ...rest) =>
          record.kind === kind
            ? Promise.reject(refused('storage_error'))
            : s.spool.append(id, record, ...rest),
      }
      await recover({ ...s.deps, drivers, spool })
      expect(s.runningTurns.all()).toHaveLength(1)
      // 没写成的后面什么都没有，更没有结尾
      expect(s.spool.pending('s1').some(isEnd)).toBe(false)
    },
  )

  it('the mark is cleared only after the end, and one that cannot be cleared stays', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1' })
    const atClear: boolean[] = []
    const runningTurns: typeof s.runningTurns = {
      ...s.runningTurns,
      clear() {
        atClear.push(s.spool.pending('s1').some(isEnd))
        return Promise.reject(refused('storage_error'))
      },
    }
    await recover({
      ...s.deps,
      drivers: { codex: stub(() => Promise.resolve(empty())) },
      runningTurns,
    })
    expect(atClear).toEqual([true])
    expect(s.runningTurns.all()).toHaveLength(1)
  })
})

describe('a record that is refused', { timeout: 60_000 }, () => {
  /** 恢复一个说过三句话的回合，第二句写不进去的原因是 `code` */
  async function refusing(code: ErrorCode) {
    const f = await fake({ turns: [[say('m1', 'a'), say('m2', 'b'), say('m3', 'c')]] })
    const nativeSessionId = await talk(f, ['go'])
    const s = await machine()
    await s.mark({ nativeSessionId })
    const spool: typeof s.spool = {
      ...s.spool,
      append: (id, record, ...rest) =>
        record.kind === 'agent_message' && record.nativeId === 'm2'
          ? Promise.reject(refused(code))
          : s.spool.append(id, record, ...rest),
    }
    await recover({ ...s.deps, drivers: { codex: driverOf(f) }, spool })
    expect(s.runningTurns.all()).toEqual([])
    return s.written()
  }

  it('as it is against the protocol: only that one is left out', async () => {
    expect(await refusing('internal')).toEqual([said('m1', 'a'), said('m3', 'c'), END])
  })

  it('as the spool of the session is full: the rest is left out, and that is said', async () => {
    expect(await refusing('spool_full')).toEqual([said('m1', 'a'), notice('spool_full'), END])
  })
})

it('an end that is refused leaves the turn without one: the mark stays', async () => {
  const s = await machine()
  await s.mark({ nativeSessionId: 'n1' })
  const spool = { ...s.spool, append: () => Promise.reject(refused('internal')) }
  await recover({ ...s.deps, drivers: { codex: stub(() => Promise.resolve(empty())) }, spool })
  expect(s.runningTurns.all()).toHaveLength(1)
})

describe('commands that were not finished', () => {
  const KINDS: Command['kind'][] = [
    ...(['check_dir', 'list_options', 'prompt', 'cancel'] as const),
    ...(['answer_approval', 'set_option', 'close_session'] as const),
  ]
  const unknown = {
    ok: false,
    error: { code: 'command_result_unknown', message: expect.any(String) as string },
  }
  const done = (result: object) => ({ state: 'done', result })

  /** 上次的程序记下了这些，还没做完 */
  async function left() {
    const s = await machine()
    for (const kind of KINDS) await s.commands.begin(kind, kind === 'prompt' ? 't1' : undefined)
    await s.commands.begin('finished')
    await s.commands.finish('finished', { ok: true })
    await writeFile(join(s.commandsDir, 'damaged.json'), '{')
    const commands = await openCommandStore(s.commandsDir)
    const drivers = { codex: stub(() => Promise.resolve(empty())) }
    return { ...s, commands, deps: { ...s.deps, commands, drivers } }
  }

  it('a prompt whose turn has a mark did start, all others are unknown', async () => {
    const s = await left()
    await s.mark({ nativeSessionId: 'n1' })
    await recover(s.deps)
    // 下次启动也还知道
    for (const commands of [s.commands, await openCommandStore(s.commandsDir)]) {
      for (const kind of KINDS.filter((kind) => kind !== 'prompt')) {
        expect(commands.get(kind)).toEqual(done(unknown))
      }
      expect(commands.get('prompt')).toEqual(done({ ok: true, result: { nativeSessionId: 'n1' } }))
      expect(commands.get('damaged')).toEqual(done(unknown))
      expect(commands.get('finished')).toEqual(done({ ok: true }))
    }
    expect(s.commands.damaged).toEqual(['damaged'])
  })

  it('a prompt whose turn has no mark is unknown, too', async () => {
    const s = await left()
    await s.mark({ nativeSessionId: 'n1', turnId: 'another' })
    await recover(s.deps)
    expect(s.commands.get('prompt')).toEqual(done(unknown))
  })

  it('have their results before the first mark is cleared', async () => {
    const s = await left()
    await s.mark({ nativeSessionId: 'n1' })
    const open: string[] = []
    await recover({
      ...s.deps,
      runningTurns: {
        ...s.runningTurns,
        clear(sessionId) {
          open.push(...s.commands.interrupted().map(({ commandId }) => commandId))
          return s.runningTurns.clear(sessionId)
        },
      },
    })
    expect(s.runningTurns.all()).toEqual([])
    expect(open).toEqual([])
  })

  it('do not hold up the turns when their results cannot be stored', async () => {
    const s = await left()
    await s.mark({ nativeSessionId: 'n1' })
    const finish = () => Promise.reject(refused('storage_error'))
    await recover({ ...s.deps, commands: { ...s.commands, finish } })
    expect(s.written()).toEqual([END])
    expect(s.lines.filter(({ message }) => message === 'result not stored')).toHaveLength(8)
  })
})

it('nothing of the content gets into the log', async () => {
  const f = await fake({ turns: [[say('m1', 'a secret')]] })
  const nativeSessionId = await talk(f, ['secret question'])
  const s = await machine()
  await s.mark({ nativeSessionId, text: 'secret question' })
  await s.mark({ nativeSessionId: 'gone', sessionId: 's2', cwd: '/secret' })
  await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
  expect(s.lines).not.toEqual([])
  expect(JSON.stringify(s.lines)).not.toContain('secret')
}, 60_000)
