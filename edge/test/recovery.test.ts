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
  doAll,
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

afterEach(() => doAll(endPrograms, closeCenters, sessionHelpers.cleanup, endAgents, removeDirs))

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
  /** 第一个程序启动时先运行的 */
  let preload: string | undefined
  afterEach(() => void (preload = undefined))

  /** 第一个程序在 `turn` 做到一半的时候 */
  async function begin(...turn: Step[]) {
    const f = await fake({ turns: [turn, [say('next', 'Fine.')]] })
    const desk = await openDesk()
    const config = configOf(f, desk.url)
    await writeHome(config)
    const first = startProgram(cli, config.home, preload ? ['--import', preload] : [])
    const peer = await desk.serve()
    peer.send({ type: 'watch', sessionId: 's1', on: true })
    const commandId = desk.prompt(peer, f)
    return { f, desk, config, first, peer, commandId, mark: stateDir(config, 'turns', 's1.json') }
  }
  type Begun = Awaited<ReturnType<typeof begin>>

  /** 再起一个，等它把第一个回合收了尾，再发一条消息：正常完成 */
  async function again({ f, desk, config, commandId }: Begun) {
    const program = startProgram(cli, config.home)
    const peer = await desk.serve(commandId)
    // 对账在补发之后。若结尾已经收到、只是确认丢了，重发的是同一个序号。
    await peer.heard('commands_state')
    await desk.recorded('turn_end')
    const kept = desk.kept()
    // 回合的结尾和指令结果分开发，结尾可能先到。
    const result = await vi.waitUntil(() => desk.results(commandId).at(-1), patient)
    expect(result).toMatchObject({ ok: true })
    const nativeSessionId = result.result!.nativeSessionId as string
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

  /** 等到中心也收到了 m1 */
  const noted = (s: Begun) => s.desk.recorded('agent_message')
  const seenLive = (s: Begun, text: string) =>
    vi.waitFor(() => {
      const live = s.peer.received.filter((m) => m.type === 'live')
      expect(JSON.stringify(live)).toContain(text)
    }, patient)

  /** 最后一句在 agent 那里说完了，程序还没读到就被杀了 */
  async function killedBeforeReading(between = list, id = 'm2'): Promise<Begun> {
    const found = say(id, 'Found it.')
    const s = await begin(say('m1', 'Looking.'), between, gate('more'), found, run, NEVER)
    await noted(s)
    // 中心确认、本机清掉了 m1，才会在恢复时用新序号再报一次
    await vi.waitFor(async () => {
      const spool = await readFile(stateDir(s.config, 'spool', 's1.jsonl'), 'utf8')
      expect(spool).not.toContain('"nativeId":"m1"')
    }, patient)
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

  it.each<[string, Step]>([
    ['a tool call', list],
    ['a warning of the adapter', { do: 'message', parts: ['Careful.'] }],
  ])('after the rest of a message that was split by %s', async (_, between) => {
    // 平时分成两条来记，重放里是一整条
    const s = await killedBeforeReading(between, 'm1')
    expect(await again(s)).toEqual([message('Looking.'), message('Found it.'), interrupted])
    const ids = s.desk.raw().flatMap((r) => (r.kind === 'agent_message' ? [r.nativeId] : []))
    expect(ids).toEqual(['m1', 'm1', 'm1#2', expect.any(String)])
  })

  /** 记 m2 的时候自己杀掉自己：写进了标记、还没写记录，或者记录刚写完 */
  async function killsItself(when: 'before' | 'after'): Promise<string> {
    const preload = join(top, `${when}.mjs`)
    await writeFile(
      preload,
      `import fs from 'node:fs'
       import { syncBuiltinESMExports } from 'node:module'
       const { open } = fs.promises
       const has = (path) => fs.readFileSync(path, 'utf8').includes('"m2"')
       const die = () => (process.kill(process.pid, 'SIGKILL'), new Promise(() => {}))
       fs.promises.open = async (path, ...rest) => {
         const isSpool = path.endsWith('/spool/s1.jsonl')
         const isDue = isSpool && has(path.replace('spool/s1.jsonl', 'turns/s1.json'))
         if (isDue && ${when === 'before'}) return die()
         const handle = await open(path, ...rest)
         if (isDue) {
           const datasync = handle.datasync.bind(handle)
           handle.datasync = () => datasync().then(() => has(path) && die())
         }
         return handle
       }
       syncBuiltinESMExports()`,
    )
    return preload
  }

  it.each(['before', 'after'] as const)('right %s the last message was stored', async (when) => {
    preload = await killsItself(when)
    const s = await begin(say('m1', 'Looking.'), list, say('m2', 'Found it.'), run, NEVER)
    expect(await s.first.exited).toEqual([null, 'SIGKILL'])
    preload = undefined
    expect(JSON.stringify(await readJson(s.mark))).toContain('"m2"')
    const spool = await readFile(stateDir(s.config, 'spool', 's1.jsonl'), 'utf8')
    expect(spool.includes('"m2"')).toBe(when === 'after')
    expect(await again(s)).toEqual([message('Looking.'), message('Found it.'), interrupted])
  })

  it.each([true, false])(
    'after the first turn ended before the result was stored (end acknowledged: %s)',
    async (ack) => {
      preload = join(top, 'delay.mjs')
      await writeFile(
        preload,
        `import fs from 'node:fs'
       import { syncBuiltinESMExports } from 'node:module'
       const { rename } = fs.promises
       fs.promises.rename = (from, to) => {
         if (to.endsWith('/commands/c1.json') && fs.existsSync(to)) return new Promise(() => {})
         return rename(from, to)
       }
       syncBuiltinESMExports()`,
      )
      const s = await begin(gate('more'), say('m1', 'Done.'))
      s.desk.confirming = ack
      await writeFile(join(s.f.dir, 'more'), '')
      expect(await s.desk.recorded('turn_end')).toMatchObject({ body: { reason: 'completed' } })
      // 另一个指令也已走完。不是在写入结尾之前杀的
      const cancel = s.desk.command(s.peer, 'cancel', { sessionId: 's1', turnId: 't1' })
      expect(await s.desk.result(cancel)).toMatchObject({ error: { code: 'no_turn_in_progress' } })
      expect(s.desk.results(s.commandId)).toEqual([])
      if (ack) {
        await vi.waitFor(async () => {
          const spool = await readFile(stateDir(s.config, 'spool', 's1.jsonl'), 'utf8')
          expect(spool.trim().split('\n')).toHaveLength(1)
        }, patient)
      }
      s.first.child.kill('SIGKILL')
      await s.first.exited
      const nativeSessionId = (await readJson(s.mark)).nativeSessionId as string
      // 已完成的回合不该再打开，即使这时 CLI 的历史读不到也不能追加错误提示
      if (ack) await rm(await historyFile(s.f))
      s.desk.confirming = true
      startProgram(cli, s.config.home)
      const peer = await s.desk.serve(s.commandId)
      expect((await peer.heard('commands_state')).seen).toEqual([
        { commandId: s.commandId, ok: true, result: { nativeSessionId } },
      ])
      expect(s.desk.raw().map((r) => r.kind)).toEqual(['agent_message', 'turn_end'])
      expect((await methodsSeen(s.f)).filter((m) => m === 'session/load')).toHaveLength(0)
      if (ack) return
      s.desk.prompt(peer, s.f, { turnId: 't2', text: 'next', nativeSessionId })
      expect(await s.desk.recorded('turn_end', 't2')).toMatchObject({
        body: { reason: 'completed' },
      })
      expect(s.desk.kept().slice(-2)[0]).toMatchObject({ body: { text: 'Fine.' } })
    },
  )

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
      for (const [id, text] of nativeIds) await runningTurns.addNativeId(sessionId, id, text)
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
type Marked = Partial<Omit<RunningTurn, 'nativeSessionId' | 'nativeIds'>> & {
  nativeSessionId: string
  nativeIds?: [id: string, text: string][]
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
  it('are the last one in the mark and those after it, in their order', async () => {
    const f = await fake({
      turns: [[say('m1', 'a'), say('m2', 'b'), say('m3', 'c'), say('m4', 'd')]],
    })
    const nativeSessionId = await talk(f, ['go'])
    const s = await machine()
    const nativeIds: Marked['nativeIds'] = [
      ['m1', 'a'],
      ['m2', 'b'],
    ]
    await s.mark({ nativeSessionId, nativeIds, lastSeq: 7 })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    // 标记写在记录之前，所以 m2 可能还没有记录
    expect(s.written()).toEqual([said('m2', 'b'), said('m3', 'c'), said('m4', 'd'), END])
    // 本机什么编号也不记得了，从中心处理到的地方接着编
    expect(s.spool.pending('s1').map(({ seq, turnId }) => [seq, turnId])).toEqual([
      [8, 't1'],
      [9, 't1'],
      [10, 't1'],
      [11, 't1'],
    ])
    expect(s.runningTurns.all()).toEqual([])
    // 返回时进程已经没了
    await sessionHelpers.noAdapters(f)
  })

  /** 真的适配器把一条消息合成一段重放，假的也是。这里改成隔开的几段各是一段 */
  async function keepApart(f: Fake, ...parts: string[]): Promise<void> {
    const file = await historyFile(f)
    const session = JSON.parse(await readFile(file, 'utf8')) as { history: Update[] }
    const [user, message, tool, ...others] = session.history
    const chunks = parts.map((text) => ({ ...message, content: { type: 'text', text } }))
    const history = [user, ...chunks.flatMap((chunk) => [chunk, tool]), ...others]
    await writeFile(file, JSON.stringify({ ...session, history }))
  }

  it('are the same as if they had been recorded during the turn', async () => {
    const long = 'long \0 text 🙂'.repeat(100_000)
    const parts = ['be\0fore ', 'after \ud83d'] as const
    const [first, second] = parts.map((part) => say('m\0one', part))
    const s1 = await start({ turns: [[first!, list, second!, say('m2', long)]] })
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
    const expected = live.map((r) => ({ kind: r.kind, id: r.nativeId, body: r.body }))
    const texts = live.map((r) => [r.nativeId, r.body.text] as [string, string])
    /** 记下了前几条的话，恢复时写什么 */
    const recovered = async (marked: number) => {
      const s = await machine()
      await s.mark({ nativeSessionId: known.native!, nativeIds: texts.slice(0, marked) })
      await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
      return s.written()
    }
    // 合成一段的，还没记下的就是一整条
    expect(await recovered(0)).toEqual([said('mone', 'before after '), expected[2], END])
    for (const marked of [1, 2, 3]) {
      expect(await recovered(marked)).toEqual([...expected.slice(marked - 1), END])
    }
    await keepApart(f, ...parts)
    for (const marked of [0, 1, 2, 3]) {
      expect(await recovered(marked)).toEqual([...expected.slice(Math.max(0, marked - 1)), END])
    }
  }, 120_000)

  /** 说过 `text` 这一条 m1、然后是 m2 的回合，标记里是 `nativeIds` */
  async function splitTurn(text: string, nativeIds: Marked['nativeIds']) {
    const f = await fake({ turns: [[say('m1', text), list, say('m2', 'last')]] })
    const nativeSessionId = await talk(f, ['go'])
    const s = await machine()
    await s.mark({ nativeSessionId, nativeIds: nativeIds! })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    const warnings = s.lines.filter(({ level }) => level === 'warn')
    return { written: s.written(), warnings }
  }

  it('go on with the next suffix, whatever came in between', async () => {
    const { written, warnings } = await splitTurn('one two three', [
      ['m1', 'one '],
      // 适配器自己说的话，重放里没有
      ['edge-1', 'Careful.'],
      ['m1#2', 'two'],
      ['edge-2', 'Careful.'],
    ])
    expect(written).toEqual([said('m1#3', ' three'), said('m2', 'last'), END])
    expect(warnings).toEqual([])
  })

  it('keep an id of the agent that only looks like one with a suffix', async () => {
    const f = await fake({ turns: [[say('a#1', 'x'), say('b#2', 'y'), say('#', 'z')]] })
    const s = await machine()
    await s.mark({ nativeSessionId: await talk(f, ['go']) })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    expect(s.written()).toEqual([said('a%231', 'x'), said('b%232', 'y'), said('%23', 'z'), END])
  })

  it('leave out blanks at the end of a message', async () => {
    const { written } = await splitTurn('one \n\n ', [['m1', 'one']])
    expect(written).toEqual([said('m1', 'one'), said('m2', 'last'), END])
  })

  it('have nothing more of a message whose recorded part was cut at the limit', async () => {
    const whole = 'x'.repeat(2 * 1024 * 1024)
    const cut = whole.slice(0, 1024 * 1024 - 2)
    const { written, warnings } = await splitTurn(whole, [['m1', cut]])
    const again = { ...said('m1', cut), body: { text: cut, truncated: true } }
    expect(written).toEqual([again, said('m2', 'last'), END])
    expect(warnings).toEqual([])
  })

  it('nor what was recorded after such a part, which cannot be found any more', async () => {
    const cut = 'x'.repeat(1024 * 1024 - 2)
    const { written, warnings } = await splitTurn(`${cut}xx and more`, [
      ['m1', cut],
      ['m1#2', 'and more'],
    ])
    expect(written).toEqual([said('m2', 'last'), END])
    expect(warnings).toEqual([])
  })

  it.each([
    ['another text', 'secret one'],
    ['less text', 'one secret and more'],
  ])('have nothing of a message that is replayed with %s', async (_, recorded) => {
    const { written, warnings } = await splitTurn('one secret', [['m1', recorded]])
    expect(written).toEqual([said('m2', 'last'), END])
    // 说一声，但不带文字
    const fields = { sessionId: 's1', turnId: 't1', messages: 1 }
    expect(warnings).toEqual([{ level: 'warn', message: 'replayed text differs', fields }])
  })

  it.each<[string, Marked['nativeIds'], string[]]>([
    ['the turn with a message in the mark', [['m1', 'one']], ['m1', 'm2']],
    ['the turn with a later part of such a message', [['m1#2', 'one']], ['m1#2', 'm2']],
    ['the last one if no message in the mark is replayed', [['edge-1', 'Careful.']], ['m3']],
  ])('are of %s, if the same was said again in a terminal', async (_, nativeIds, ids) => {
    const f = await fake({ turns: [[say('m1', 'one'), say('m2', 'two')], [say('m3', 'three')]] })
    const nativeSessionId = await talk(f, ['go'])
    await talk(f, ['go'], nativeSessionId)
    const s = await machine()
    await s.mark({ nativeSessionId, nativeIds: nativeIds! })
    await recover({ ...s.deps, drivers: { codex: driverOf(f) } })
    expect(s.written().map((r) => ('id' in r ? r.id : r.kind))).toEqual([...ids, 'turn_end'])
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

  it('does not reopen a turn with its own end still in the spool', async () => {
    const s = await machine()
    const open = vi.fn(() => Promise.reject(refused('internal')))
    await s.mark({ nativeSessionId: 'n1' })
    const at = new Date(s.clock.now()).toISOString()
    await s.spool.append('s1', {
      kind: 'turn_end',
      body: { reason: 'completed' },
      turnId: 't1',
      at,
    })
    await recover({ ...s.deps, drivers: { codex: stub(open) } })
    expect(open).not.toHaveBeenCalled()
    expect(s.written()).toEqual([{ kind: 'turn_end', body: { reason: 'completed' } }])
    expect(s.runningTurns.all()).toEqual([])
  })

  it('does not repeat approvals or warnings if only the end failed to be saved', async () => {
    const s = await machine()
    await s.mark({ nativeSessionId: 'n1', pendingApprovals: ['a1'] })
    const at = new Date(s.clock.now()).toISOString()
    await s.spool.append('s1', {
      kind: 'turn_end',
      body: { reason: 'completed' },
      turnId: 'old',
      at,
    })
    const drivers = { codex: stub(() => Promise.reject(refused('internal'))) }
    const spool: typeof s.spool = {
      ...s.spool,
      append: (id, record, ...rest) =>
        record.kind === 'turn_end'
          ? Promise.reject(refused('storage_error'))
          : s.spool.append(id, record, ...rest),
    }
    await recover({ ...s.deps, drivers, spool })
    expect(s.runningTurns.all()).toHaveLength(1)
    await recover({ ...s.deps, drivers })
    expect(s.written().slice(1)).toEqual([
      { kind: 'approval_resolved', body: { approvalId: 'a1', outcome: 'expired' } },
      notice('internal'),
      END,
    ])
    expect(s.runningTurns.all()).toEqual([])
  })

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
  it.each([false, true])(
    'leaves room for new words by skipping what is in the spool, more: %s',
    async (more) => {
      const text = 'a'.repeat(512)
      const first = say('m1', text)
      const f = await fake({ turns: [more ? [first, say('m2', 'new')] : [first]] })
      const s = await machine()
      await s.mark({ nativeSessionId: await talk(f, ['go']), nativeIds: [['m1', text]] })
      const at = new Date(s.clock.now()).toISOString()
      await s.spool.append('s1', {
        kind: 'agent_message',
        turnId: 't1',
        at,
        nativeId: 'm1',
        body: { text },
      })
      // 刚满，或者只剩一个字节：再写一次 m1 就会挤掉 m2
      const size = Buffer.byteLength(JSON.stringify(s.spool.pending('s1')[0])) + 1
      const spool = await openSpool(s.spoolDir, { limitBytes: size + Number(more) })
      await recover({ ...s.deps, drivers: { codex: driverOf(f) }, spool })
      const all = spool.pending('s1')
      expect(all.map((r) => (r.kind === 'agent_message' ? r.nativeId : r.kind))).toEqual(
        more ? ['m1', 'm2', 'turn_end'] : ['m1', 'turn_end'],
      )
      expect(s.runningTurns.all()).toEqual([])
    },
  )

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
    expect(s.runningTurns.all()).toMatchObject([{ turnId: 't1', nativeSessionId: 'n1' }])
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

it('只有旧标记不证明派活成功，不能把同文旧消息补给新回合', async () => {
  const f = await fake({ turns: [[say('old', 'earlier')]] })
  const nativeSessionId = await talk(f, ['go'])
  const s = await machine()
  await s.mark({ nativeSessionId, legacy: true })
  await s.commands.begin('requested', 't1')
  const commands = await openCommandStore(s.commandsDir)
  await recover({ ...s.deps, commands, drivers: { codex: driverOf(f) } })
  expect(commands.get('requested')).toMatchObject({
    state: 'done',
    result: { ok: false, error: { code: 'command_result_unknown' } },
  })
  expect(s.written()).toEqual([notice('command_result_unknown'), END])
  expect(await methodsSeen(f)).not.toContain('session/load')
  expect(s.runningTurns.all()).toEqual([])
})

it('旧标记的送达未知写盘失败，重启再写指令结果且只收尾一次', async () => {
  const s = await machine()
  await s.mark({ nativeSessionId: 'n1', legacy: true })
  await s.commands.begin('requested', 't1')
  const drivers = { codex: stub(() => Promise.resolve(empty())) }
  await recover({
    ...s.deps,
    drivers,
    commands: {
      ...(await openCommandStore(s.commandsDir)),
      finish: () => Promise.reject(refused('storage_error')),
    },
  })
  expect(s.runningTurns.all()).toMatchObject([{ turnId: 't1', legacy: true }])
  const commands = await openCommandStore(s.commandsDir)
  await recover({ ...s.deps, commands, drivers })
  expect(commands.get('requested')).toMatchObject({
    state: 'done',
    result: { ok: false, error: { code: 'command_result_unknown' } },
  })
  expect(s.written()).toEqual([notice('command_result_unknown'), END])
  expect(s.runningTurns.all()).toEqual([])
})

it('已答回执已清队，重启后按进度识别原卡，不再补报失效', async () => {
  const s = await machine()
  await s.mark({ nativeSessionId: 'n1', pendingApprovals: ['a1', 'a2'] })
  const at = '2026-12-30T00:00:00.000Z'
  await s.spool.appendTracked('s1', {
    turnId: 't1',
    at,
    eventId: 'resolved',
    kind: 'approval_resolved',
    body: { approvalId: 'a1', outcome: 'answered', optionId: 'yes' },
  })
  await s.spool.applyAck({ type: 'records_ack', sessionId: 's1', ackedSeq: 1 }, [1])
  const spool = await openSpool(s.spoolDir)
  const deps = { ...s.deps, spool, drivers: { codex: stub(() => Promise.resolve(empty())) } }
  await recover(deps)
  await recover(deps)
  expect(spool.pending('s1')).toMatchObject([
    { kind: 'approval_resolved', body: { approvalId: 'a2', outcome: 'expired' } },
    { kind: 'turn_end' },
  ])
  expect(s.runningTurns.all()).toEqual([])
})
