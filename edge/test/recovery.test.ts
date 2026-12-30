import { Replay } from '../src/driver/acp/reopen.js'
import { Translator } from '../src/driver/acp/translate.js'
import { planReuse } from './driver/tool-cases.js'
import { lateReceipts } from './store/recovery-cases.js'
import { copyFile, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Command, ErrorCode, ToolCallBody, ToolSummary } from '@nerveagents/protocol'
import { checkDir } from '../src/checkdir.js'
import type { AgentDriver, DriverSession, DriverEvent, ToolActivity } from '../src/driver/types.js'
import { EdgeError } from '../src/errors.js'
import { createRecovery, recover } from '../src/recovery.js'
import { createSessionManager } from '../src/session/session-manager.js'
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
    // 旧回合不发工具标题。等调用后的下一段实时正文，确保命令已开始且尚未结束。
    const s = await begin(say('m1', 'Looking.'), run, say('m2', 'Working.'), NEVER)
    await seenLive(s, 'Working.')
    await noted(s)
    expect(s.peer.received.filter((m) => m.type === 'live').map((m) => m.event.kind)).toEqual([
      'message_delta',
      'message_delta',
    ])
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

describe('工具恢复', () => {
  const started: DriverEvent = { type: 'turn_started', text: 'go', replayed: true }
  const phrase = (messageId: string, text: string): DriverEvent[] => [
    { type: 'message_delta', messageId, text, replayed: true },
    { type: 'message_done', messageId, replayed: true },
  ]
  const message = (nativeId: string, text: string) => ({
    kind: 'agent_message' as const,
    nativeId,
    body: { text },
  })
  const summary = (status: ToolSummary['status']): ToolSummary => ({
    action: 'run_command',
    status,
    runtime: 'unknown',
    history: 'unknown',
  })
  function body(
    key: string,
    status: ToolSummary['status'] = 'running',
    threadId = 'n1',
  ): ToolCallBody {
    return {
      callKey: key,
      ref: {
        driver: 'codex',
        format: 1,
        bindingVersion: 1,
        state: 'pending',
        threadId,
        scopeId: 'scope',
        itemType: 'commandExecution',
        itemId: 'item_' + key,
      },
      summary: summary(status),
    }
  }
  function activity(
    key: string,
    status: ToolSummary['status'] = 'succeeded',
    thread = 'n1',
  ): ToolActivity {
    const { ref, summary } = body(key, status, thread)
    return {
      type: 'activity',
      first: true,
      executionId: 'replay',
      replayed: true,
      callKey: 'other_' + key,
      ref: ref!,
      summary,
    }
  }
  const enabled = { kind: 'tool_tracking' as const, body: { mode: 'enabled' as const } }
  const gap = { kind: 'tool_tracking', body: { mode: 'incomplete' } }
  const at = '2026-12-30T00:00:00.000Z'
  const calls = (key: string, status?: ToolSummary['status']) => ({
    kind: 'tool_call' as const,
    body: body(key, status),
  })

  async function interrupted(
    stage: 'prepared' | 'attempting' | 'delivered',
    events: DriverEvent[] = [started, ...phrase('old', 'old conclusion')],
  ) {
    const s = await machine()
    await s.commands.begin('c1', 't1')
    await s.mark({
      nativeSessionId: 'n1',
      tracking: { commandId: 'c1', executionId: 'e1', before: 'before', delivery: 'prepared' },
    })
    if (stage !== 'prepared') await s.runningTurns.advance('s1', 't1', 'attempting')
    if (stage === 'delivered') await s.runningTurns.advance('s1', 't1', 'delivered')
    const open = vi.fn(async () => ({
      ...empty(),
      events: (async function* () {
        yield* events
      })(),
    }))
    const drivers = { codex: stub(open) }
    const commands = await openCommandStore(s.commandsDir)
    type Stub<T> = T extends unknown
      ? Omit<T, 'at' | 'turnId' | 'eventId'> & { eventId?: string }
      : never
    type WithoutTime = Stub<import('../src/store/spool.js').NewRecord>
    let n = 0
    const add = (record: WithoutTime) =>
      s.spool.append('s1', {
        ...record,
        at,
        turnId: 't1',
        eventId: record.eventId ?? 'event_' + ++n,
      })
    return { ...s, open, commands, add, deps: { ...s.deps, commands, drivers } }
  }
  it.each(['prepared', 'attempting', 'delivered'] as const)(
    '阶段 %s 不凭同文旧记录读回结论',
    async (stage) => {
      const s = await interrupted(stage)
      await recover(s.deps)
      const code = stage === 'prepared' ? 'command_undelivered' : 'command_result_unknown'
      const result =
        stage === 'delivered'
          ? { ok: true, result: { nativeSessionId: 'n1' } }
          : { ok: false, error: { code }, ...(stage === 'attempting' && { promptBinding: 'n1' }) }
      expect(s.commands.get('c1')).toMatchObject({ state: 'done', result })
      expect(s.open).not.toHaveBeenCalled()
      expect(s.written()).toEqual(stage === 'delivered' ? [enabled, gap, END] : [END])
      expect(s.spool.pending('s1').every((r) => !!r.eventId)).toBe(true)
      expect(s.runningTurns.all()).toEqual([])
    },
  )
  it('原指令号不相符时不能以相同回合标记确认其他派活指令', async () => {
    const s = await interrupted('delivered')
    await s.commands.begin('wrong', 't1')
    const commands = await openCommandStore(s.commandsDir)
    await recover({ ...s.deps, commands })
    expect(commands.get('wrong')).toMatchObject({
      result: { ok: false, error: { code: 'command_result_unknown' } },
    })
  })
  it('已交付的工具和文字共同构成前缀，重放修改原行并按原位置补缺失尾部', async () => {
    const s = await interrupted('delivered', [
      started,
      ...phrase('old', 'wrong'),
      activity('a', 'failed'),
      started,
      ...phrase('m1', 'first'),
      activity('a'),
      activity('b', 'failed'),
      ...phrase('m2', 'second'),
    ])
    await s.add(enabled)
    await s.add(message('m1', 'first'))
    await s.add(calls('a'))
    await s.spool.applyAck({ type: 'records_ack', sessionId: 's1', ackedSeq: 3 }, [1, 2, 3])
    await recover(s.deps)
    const pending = s.spool.pending('s1')
    expect(pending).toMatchObject([
      {
        seq: 4,
        kind: 'tool_update',
        body: { callKey: 'a', ref: { state: 'unavailable' }, summary: { status: 'succeeded' } },
      },
      {
        seq: 5,
        kind: 'tool_call',
        body: { ref: { state: 'unavailable', itemId: 'item_b' }, summary: { status: 'failed' } },
      },
      { seq: 6, ...message('m2', 'second') },
      { seq: 7, ...END },
    ])
    expect(pending.every((r) => !!r.eventId)).toBe(true)
    await recover(s.deps)
    expect(s.spool.pending('s1')).toEqual(pending)
  })
  it.each([
    ['同文旧回合', [started, ...phrase('old', 'first'), activity('a')]],
    ['条目重复', [started, ...phrase('m1', 'first'), activity('a'), activity('a')]],
    ['原生会话冲突', [started, ...phrase('m1', 'first'), activity('a', 'failed', 'another')]],
    [
      '候选不唯一',
      [
        started,
        ...phrase('m1', 'first'),
        activity('a'),
        started,
        ...phrase('m1', 'first'),
        activity('a'),
      ],
    ],
    ['正文不符', [started, ...phrase('m1', 'other'), activity('a')]],
    ['工具与正文换序', [started, activity('a'), ...phrase('m1', 'first')]],
    ['遗漏先前工具', [started, ...phrase('m1', 'first')]],
    ['错回合', [{ ...started, text: 'other' }, ...phrase('m1', 'first'), activity('a')]],
    ['实时事件', [started, ...phrase('m1', 'first'), { ...activity('a'), replayed: undefined }]],
  ] as [string, DriverEvent[]][])('%s 不能恢复未核实的尾部', async (_, events) => {
    const s = await interrupted('delivered', [...events, ...phrase('unrelated', 'never')])
    await s.add(enabled)
    await s.add(message('m1', 'first'))
    await s.add(calls('a'))
    await recover(s.deps)
    expect(s.spool.pending('s1').slice(3)).toMatchObject([
      { kind: 'tool_update', body: { callKey: 'a', summary: { status: 'unknown' } } },
      gap,
      END,
    ])
  })
  it('同号正文跨工具合并重放，已确认的首段不重发，尾段写完再中止不重复', async () => {
    const s = await interrupted('delivered', [
      started,
      ...phrase('m%232', '前一半后一半'),
      activity('a'),
      activity('b', 'failed'),
    ])
    await s.add(enabled)
    await s.add(message('m%232', '前一半'))
    await s.add(calls('a'))
    await s.spool.applyAck({ type: 'records_ack', sessionId: 's1', ackedSeq: 3 }, [1, 2, 3])
    const spool = {
      ...s.spool,
      append: async (...args: Parameters<typeof s.spool.append>) => {
        if (args[1].kind === 'tool_call') throw refused('storage_error')
        return s.spool.append(...args)
      },
    }
    await recover({ ...s.deps, spool })
    const pending = s.spool.pending('s1')
    expect(pending).toMatchObject([
      { seq: 4, kind: 'tool_update', body: { callKey: 'a', summary: { status: 'succeeded' } } },
      { seq: 5, ...message('m%232#2', '后一半') },
    ])
    await recover(s.deps)
    expect(s.spool.pending('s1')).toMatchObject([
      ...pending,
      {
        seq: 6,
        kind: 'tool_call',
        body: { ref: { itemId: 'item_b' }, summary: { status: 'failed' } },
      },
      { seq: 7, ...END },
    ])
  })
  it('同号正文跨工具合并重放，按已记各段的长度和摘要核实整段前缀', async () => {
    const s = await interrupted('delivered', [
      started,
      ...phrase('m', '一🌱三'),
      activity('a'),
      activity('b'),
    ])
    await s.add(enabled)
    await s.add(message('m', '一'))
    await s.add(calls('a'))
    await s.add(message('m#2', '🌱'))
    await s.add(calls('b'))
    await recover(s.deps)
    expect(s.spool.pending('s1').slice(5)).toMatchObject([
      { kind: 'tool_update', body: { callKey: 'a' } },
      { kind: 'tool_update', body: { callKey: 'b' } },
      message('m#3', '三'),
      END,
    ])
  })
  it.each([
    [
      '同文候选',
      [
        started,
        ...phrase('m', '一'),
        activity('a'),
        started,
        ...phrase('m', '一二'),
        activity('a'),
      ],
    ],
    ['换序', [started, ...phrase('m', '一二'), activity('b'), activity('a')]],
    ['原号仍分段', [started, ...phrase('m', '一二'), activity('a'), ...phrase('m#2', '三')]],
  ] as [string, DriverEvent[]][])('同号正文跨工具合并重放，%s 不猜尾段', async (_, events) => {
    const s = await interrupted('delivered', events)
    await s.add(enabled)
    await s.add(message('m', '一'))
    await s.add(calls('a'))
    await recover(s.deps)
    expect(s.spool.pending('s1').slice(3)).toMatchObject([
      { kind: 'tool_update', body: { callKey: 'a', summary: { status: 'unknown' } } },
      gap,
      END,
    ])
  })
  it.each([
    ['确实截断', 'a', 1024 * 1024 - 2, true, false],
    ['刚好写满但未截断', 'a', 1024 * 1024 - 2, false, true],
    // 每个控制符编码成 6 字节，剩余 2 字节不够容纳 3 字节的下一字。
    ['控制符转义后截断', '\u0001', 174_762, true, false],
    ['旧进度可能截断', '\u0001', 174_762, undefined, false],
    ['旧进度可排除截断', '首段', 1, undefined, true],
  ] as const)(
    '同号正文跨工具合并重放，%s，按原截断标志决定是否补尾段',
    async (_, char, length, truncated, addTail) => {
      const text = char.repeat(length)
      const s = await interrupted('delivered', [
        started,
        ...phrase('m', text + '尾'),
        activity('a'),
      ])
      await s.add(enabled)
      await s.add({ ...message('m', text), body: { text, ...(truncated && { truncated }) } })
      await s.add(calls('a'))
      await s.spool.applyAck({ type: 'records_ack', sessionId: 's1', ackedSeq: 3 }, [1, 2, 3])
      const saved = await openSpool(s.spoolDir)
      const spool = {
        ...saved,
        progress(...args: Parameters<typeof saved.progress>) {
          const entries = saved.progress(...args)
          if (truncated === undefined) {
            for (const entry of entries) if (entry.kind === 'agent_message') delete entry.truncated
          }
          return entries
        },
      }
      await recover({ ...s.deps, spool })
      expect(spool.pending('s1')).toMatchObject([
        { kind: 'tool_update', body: { callKey: 'a', summary: { status: 'succeeded' } } },
        ...(addTail ? [message('m#2', '尾')] : []),
        END,
      ])
      if (truncated !== undefined)
        expect(saved.progress('s1', 't1')[1]).toMatchObject({ kind: 'agent_message', truncated })
    },
  )
  it('前缀后重新分段，同号消息按已记长度继续，重启不重复', async () => {
    const s = await interrupted('delivered', [
      started,
      ...phrase('m', 'onetwothree'),
      activity('b'),
    ])
    await s.add(enabled)
    await s.add(message('m', 'one'))
    await s.add(message('m#2', 'two'))
    let fail = true
    const spool = {
      ...s.spool,
      append: async (...args: Parameters<typeof s.spool.append>) => {
        if (fail && args[1].kind === 'turn_end') {
          fail = false
          throw refused('storage_error')
        }
        return s.spool.append(...args)
      },
    }
    await recover({ ...s.deps, spool })
    expect(s.runningTurns.all()).toHaveLength(1)
    const first = s.spool.pending('s1')
    expect(first.slice(3)).toMatchObject([message('m#3', 'three'), { kind: 'tool_call' }])
    await recover(s.deps)
    expect(s.spool.pending('s1')).toEqual([...first, expect.objectContaining(END)])
    expect(s.runningTurns.all()).toEqual([])
  })
  it('已答清队后原命令仍可核实，未答卡只补一次失效，未出现的卡不虚构', async () => {
    const s = await interrupted('delivered')
    await s.commands.begin('answer')
    const commands = await openCommandStore(s.commandsDir)
    await s.add(enabled)
    for (const approvalId of ['done', 'pending', 'missing']) {
      await s.runningTurns.addApproval('s1', approvalId)
      if (approvalId !== 'missing')
        await s.add({
          kind: 'approval_requested',
          body: {
            approvalId,
            toolKind: 'read',
            title: 'Read',
            detail: {},
            options: [{ optionId: 'yes', kind: 'allow_once', label: 'allow' }],
          },
        })
    }
    await s.add({
      kind: 'approval_resolved',
      eventId: 'answer',
      body: { approvalId: 'done', outcome: 'answered', optionId: 'yes' },
    })
    await s.spool.applyAck({ type: 'records_ack', sessionId: 's1', ackedSeq: 4 }, [1, 2, 3, 4])
    const spool = await openSpool(s.spoolDir)
    await recover({ ...s.deps, spool, commands })
    expect(commands.get('answer')).toEqual({ state: 'done', result: { ok: true } })
    expect(spool.pending('s1')).toMatchObject([
      { kind: 'approval_resolved', body: { approvalId: 'pending', outcome: 'expired' } },
      gap,
      END,
    ])
  })

  describe('在线重试', () => {
    it.each(['append', 'clear'] as const)(
      '恢复写入 %s 失败只让原会话等候，恢复空间后先补结尾，再释放标记',
      async (point) => {
        const s = await interrupted('delivered')
        await s.mark({
          sessionId: 's2',
          turnId: 't2',
          nativeSessionId: 'n2',
          tracking: { commandId: 'c2', executionId: 'e2', delivery: 'prepared' },
        })
        let full = true
        const spool = {
          ...s.spool,
          append: async (...args: Parameters<typeof s.spool.append>) => {
            if (full && point === 'append' && args[0] === 's1' && args[1].kind === 'turn_end')
              throw refused('storage_error')
            return s.spool.append(...args)
          },
        }
        const runningTurns = {
          ...s.runningTurns,
          clear: async (...args: Parameters<typeof s.runningTurns.clear>) => {
            if (full && point === 'clear' && args[0] === 's1') throw refused('storage_error')
            return s.runningTurns.clear(...args)
          },
        }
        const recovery = createRecovery({ ...s.deps, spool, runningTurns })
        await recovery.start()
        expect(s.written('s2')).toEqual([END])
        expect(recovery.busy('s1')).toBe(true)
        expect(recovery.busy('s2')).toBe(false)
        s.clock.advance(5000)
        await s.clock.untilArmed(5000)
        expect(s.runningTurns.all().map((m) => m.turnId)).toEqual(['t1'])
        full = false
        s.clock.advance(5000)
        await vi.waitFor(() => expect(recovery.busy('s1')).toBe(false))
        expect(s.runningTurns.all()).toEqual([])
        expect(s.written()).toEqual([enabled, gap, END])
        await recovery.stop()
        expect(s.clock.pending()).toBe(0)
      },
    )
    it('没有写成的指令结果先保存，已写进队列的结尾不再追加', async () => {
      const s = await interrupted('delivered')
      let complete: (() => Promise<void>) | undefined
      const recovery = createRecovery({
        ...s.deps,
        commands: {
          ...s.commands,
          async finish() {
            throw refused('storage_error')
          },
        },
        retryResult(id, result, settled) {
          complete = async () => {
            await s.commands.finish(id, result)
            await settled?.()
          }
        },
      })
      await recovery.start()
      expect(s.runningTurns.all()).toHaveLength(1)
      expect(s.written()).toEqual([enabled, gap, END])
      await complete!()
      expect(s.runningTurns.all()).toEqual([])
      expect(recovery.busy('s1')).toBe(false)
      expect(s.written()).toEqual([enabled, gap, END])
      await recovery.stop()
    })
    it.each(['attempting', 'delivered', 'enabled'] as const)(
      '交付中断点 %s 等旧执行退出后再对账，不重新执行',
      async (fault) => {
        const s = await machine()
        const prompt = vi.fn(() => {
          if (fault === 'attempting') throw refused('adapter_exited')
        })
        const drivers = { codex: stub(async () => ({ ...empty(), prompt })) }
        const deps = { ...s.deps, drivers }
        const recovery = createRecovery(deps)
        await recovery.start()
        const runningTurns = {
          ...s.runningTurns,
          advance: async (...args: Parameters<typeof s.runningTurns.advance>) => {
            if (fault === 'delivered' && args[2] === 'delivered') throw refused('storage_error')
            await s.runningTurns.advance(...args)
          },
        }
        const records = {
          ...s.spool,
          append: async (...args: Parameters<typeof s.spool.append>) => {
            if (fault === 'enabled' && args[1].kind === 'tool_tracking')
              throw refused('storage_error')
            return s.spool.append(...args)
          },
        }
        const manager = createSessionManager({
          ...deps,
          runningTurns,
          recovery,
          records,
          live: { emit() {} },
          info: { emit() {} },
          idleMs: 60000,
        })
        const p = {
          sessionId: 's1',
          turnId: 't1',
          text: 'go',
          agent: 'codex' as const,
          cwd: '/',
          options: {},
          nativeSessionId: 'n1',
          lastSeq: 0,
          trackTools: true,
        }
        await s.commands.begin('c1', 't1')
        const task = manager.prompt(p, undefined, 'c1')
        if (fault === 'attempting')
          await expect(task).rejects.toMatchObject({ code: 'command_result_unknown' })
        else await expect(task).resolves.toMatchObject({ nativeSessionId: 'n1' })
        await expect(manager.prompt({ ...p, turnId: 't2' }, undefined, 'c2')).rejects.toMatchObject(
          { code: 'storage_error' },
        )
        await s.clock.untilArmed(5000)
        s.clock.advance(5000)
        await s.clock.untilArmed(5000)
        expect(s.runningTurns.all()).toHaveLength(1)
        await s.commands.finish(
          'c1',
          fault === 'attempting'
            ? { ok: false, error: { code: 'command_result_unknown', message: 'uncertain' } }
            : { ok: true, result: { nativeSessionId: 'n1' } },
        )
        s.clock.advance(5000)
        await vi.waitFor(() => expect(recovery.busy('s1')).toBe(false))
        expect(s.runningTurns.all()).toEqual([])
        expect(s.written()).toEqual(fault === 'attempting' ? [END] : [enabled, gap, END])
        expect(prompt).toHaveBeenCalledOnce()
        await manager.stop()
        await recovery.stop()
      },
    )
    it('删除会话取消等待重试，不能再生成旧消息', async () => {
      const s = await interrupted('delivered')
      const recovery = createRecovery({
        ...s.deps,
        spool: {
          ...s.spool,
          append: async () => {
            throw refused('storage_error')
          },
        },
      })
      await recovery.start()
      expect(recovery.busy('s1')).toBe(true)
      await recovery.drop('s1')
      expect(s.clock.pending()).toBe(0)
      await s.runningTurns.clear('s1')
      s.clock.advance(5000)
      await recovery.stop()
      expect(s.written()).toEqual([])
    })
  })

  describe('阶段证据', () => {
    const card = {
      toolKind: 'switch_mode',
      title: 'Plan',
      detail: {},
      options: [
        { optionId: 'implement_plan', kind: 'allow_once', label: 'go' },
        { optionId: 'revise_plan', kind: 'reject_once', label: 'no' },
      ],
    } as const
    const approvalId = 'card'
    it.each(['pair', 'first', 'firstConflict'] as const)('阶段丢失时同号重放 %s', async (mode) => {
      const tr = new Translator()
      tr.begin({ threadId: 'n1', scopeId: 'new', executionId: 'acp', replayed: true })
      const replay = new Replay()
      replay.userChunk({ content: { type: 'text', text: 'go' } })
      const call = {
        sessionUpdate: 'tool_call',
        toolCallId: 'item_a',
        kind: 'execute',
        name: 'exec_command',
        status: 'completed',
        rawInput: { command: 'true' },
        rawOutput: { exit_code: 0 },
      }
      const updates = [
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: 'start' },
        },
        ...(mode === 'first' ? [] : [call]),
        { ...call, status: 'failed', rawOutput: { exit_code: 7 } },
      ]
      for (const update of updates) for (const ev of tr.update(update)) replay.add(ev)
      for (const ev of tr.boundary()) replay.add(ev)
      const history = replay.finish()
      expect(history.filter((e) => e.type === 'activity')).toMatchObject([
        { ref: { state: mode === 'first' ? 'pending' : 'conflict', itemId: 'item_a' } },
      ])
      const s = await interrupted('delivered', history)
      await s.add(enabled)
      await s.add(message('m1', 'start'))
      const original = body('a', mode === 'first' ? 'unknown' : 'succeeded')
      await s.add({ kind: 'tool_call', body: original })
      await s.add({
        kind: 'tool_scope',
        body: { threadId: 'n1', scopeId: 'scope', turnIds: ['turn_1'] },
      })
      await s.add({
        kind: 'tool_update',
        body: {
          ...original,
          ref: { ...original.ref!, bindingVersion: 2, state: 'confirmed', nativeTurnId: 'turn_1' },
        },
      })
      await s.add({
        kind: 'approval_requested',
        body: { ...card, options: [...card.options], approvalId },
      })
      await s.add({
        kind: 'approval_resolved',
        eventId: 'cmd',
        body: { approvalId, outcome: 'answered', optionId: 'implement_plan' },
      })
      if (mode === 'pair') {
        const second = body('b', 'succeeded')
        second.ref = { ...second.ref!, itemId: 'item_a', scopeId: 'second' }
        await s.add({ kind: 'tool_call', body: second })
        await s.add({
          kind: 'tool_scope',
          body: { threadId: 'n1', scopeId: 'second', turnIds: ['turn_2'] },
        })
        await s.add({
          kind: 'tool_update',
          body: {
            ...second,
            ref: { ...second.ref!, bindingVersion: 2, state: 'confirmed', nativeTurnId: 'turn_2' },
          },
        })
      }
      const before = s.written().length
      await recover(s.deps)
      expect(s.written().slice(before)).toEqual([gap, END])
    })
    it('范围已持久化，实际 ACP 不回传回合编号，不应因重放丢掉已证实范围', async () => {
      const s = await interrupted('delivered', [started, activity('a')])
      await s.add(enabled)
      await s.add(calls('a', 'succeeded'))
      await s.add({
        kind: 'tool_scope',
        body: { threadId: 'n1', scopeId: 'scope', turnIds: ['turn_1'] },
      })
      await recover(s.deps)
      expect(s.written()[3]).toMatchObject({
        kind: 'tool_update',
        body: { callKey: 'a', ref: { state: 'confirmed', nativeTurnId: 'turn_1' } },
      })
    })

    it.each(['turn_1', 'turn_2'] as const)(
      '批准后只撤销有原生阶段证据的冲突 %s',
      async (nativeTurnId) => {
        const row = activity('a', 'failed')
        row.ref = { ...row.ref, state: 'conflict', nativeTurnId }
        const s = await interrupted('delivered', [started, row])
        await s.add(enabled)
        const first = body('a', 'succeeded')
        await s.add({ kind: 'tool_call', body: first })
        await s.add({
          kind: 'tool_scope',
          body: { threadId: 'n1', scopeId: 'scope', turnIds: ['turn_1'] },
        })
        await s.add({
          kind: 'tool_update',
          body: {
            ...first,
            ref: { ...first.ref!, bindingVersion: 2, state: 'confirmed', nativeTurnId: 'turn_1' },
          },
        })
        await s.add({
          kind: 'approval_requested',
          body: { ...card, options: [...card.options], approvalId },
        })
        await s.add({
          kind: 'approval_resolved',
          eventId: 'cmd',
          body: { approvalId, outcome: 'answered', optionId: 'implement_plan' },
        })
        const before = s.written().length
        await recover(s.deps)
        const changed = {
          kind: 'tool_update',
          body: {
            callKey: 'a',
            summary: { status: 'succeeded' },
            ref: { state: 'conflict', nativeTurnId },
          },
        }
        expect(s.written().slice(before)).toMatchObject(
          nativeTurnId === 'turn_1' ? [changed, gap, END] : [gap, END],
        )
      },
    )

    it.each(['late', 'duplicate', 'conflict', 'prior', 'other', 'multiple', 'ambiguous'] as const)(
      '范围缺少唯一正向证据时不能借用 %s',
      async (variant) => {
        const row = activity('a')
        if (variant === 'conflict') row.ref.state = 'conflict'
        const s = await interrupted('delivered', [started, row])
        await s.add(enabled)
        if (variant !== 'late') await s.add(calls('a', 'succeeded'))
        const scope = {
          kind: 'tool_scope' as const,
          body: {
            threadId: variant === 'other' ? 'n2' : 'n1',
            scopeId: 'scope',
            turnIds: variant === 'multiple' ? ['n', 'm'] : [variant === 'prior' ? 'before' : 'n'],
          },
        }
        await s.add(scope)
        if (variant === 'late') await s.add(calls('a', 'succeeded'))
        if (variant === 'ambiguous')
          await s.add({ ...scope, body: { ...scope.body, turnIds: ['m'] } })
        if (variant === 'duplicate') {
          const next = body('b', 'failed')
          next.ref!.itemId = 'item_a'
          await s.add({ kind: 'tool_call', body: next })
        }
        const before = s.written().length
        await recover(s.deps)
        expect(s.written().slice(before)[0]).toMatchObject({
          kind: 'tool_update',
          body: { callKey: 'a', ref: { state: 'unavailable' } },
        })
      },
    )

    it.each(['before', 'declined'] as const)('计划尚未答复或明确拒绝 %s', async (mode) => {
      const s = await interrupted('delivered', [
        started,
        ...phrase('m', 'start'),
        activity('a', 'failed'),
      ])
      await s.add(enabled)
      await s.add(message('m', 'start'))
      await s.add(calls('a', 'unknown'))
      await s.add({
        kind: 'approval_requested',
        body: { ...card, options: [...card.options], approvalId },
      })
      if (mode === 'declined')
        await s.add({
          kind: 'approval_resolved',
          eventId: 'cmd',
          body: { approvalId, outcome: 'answered', optionId: 'revise_plan' },
        })
      const before = s.written().length
      await recover(s.deps)
      const tail = s.written().slice(before)
      expect(tail[0]).toMatchObject({
        kind: 'tool_update',
        body: { summary: { status: mode === 'declined' ? 'failed' : 'unknown' } },
      })
      expect(tail.filter((r) => r.kind === 'approval_resolved')).toHaveLength(
        mode === 'declined' ? 0 : 1,
      )
      expect(tail.at(-1)).toEqual(END)
    })

    it.each(['matched', 'missing', 'reversed'] as const)(
      '批准后同号调用按原生阶段核对 %s',
      async (mode) => {
        const replay: DriverEvent[] = [started]
        const s = await interrupted('delivered', replay)
        const { history, steps } = structuredClone(planReuse.input)
        const correction = structuredClone(lateReceipts[1])
        const plan = steps.find((step) => 'request' in step)
        if (!plan || !('request' in plan)) throw new Error('missing plan fixture')
        await s.add(enabled)
        for (const [index, turnName] of ['turn_1', 'turn_2'].entries()) {
          const scopeId = 'scope_' + index
          const native = history[turnName]![0]!
          const original = body('k' + (index + 1), index ? 'succeeded' : 'unknown')
          const ref = {
            ...original.ref!,
            itemId: native.id,
            scopeId,
            nativeTurnId: turnName,
            bindingVersion: 2,
            state: 'confirmed' as const,
          }
          const pendingRef = { ...original.ref!, itemId: native.id, scopeId }
          await s.add({ kind: 'tool_call', body: { ...original, ref: pendingRef } })
          await s.add({
            kind: 'tool_scope',
            body: { threadId: 'n1', scopeId, turnIds: [turnName] },
          })
          await s.add({ kind: 'tool_update', body: { ...original, ref } })
          if (!index) {
            const approvalId = plan.approvalId
            await s.runningTurns.addApproval('s1', approvalId)
            await s.add({
              kind: 'approval_requested',
              body: {
                approvalId,
                toolKind: 'switch_mode',
                title: 'Plan',
                detail: {},
                options: [{ optionId: 'implement_plan', kind: 'allow_once', label: 'continue' }],
              },
            })
            await s.add({
              kind: 'approval_resolved',
              eventId: 'cmd',
              body: { approvalId, outcome: 'answered', optionId: 'implement_plan' },
            })
          }
          const row = activity('shared', index ? 'succeeded' : correction.status)
          row.ref =
            mode === 'missing'
              ? pendingRef
              : {
                  ...ref,
                  nativeTurnId: mode === 'matched' ? turnName : index ? 'turn_1' : 'turn_2',
                }
          replay.push(row)
        }
        replay.push(...phrase('tail', 'done'))
        const from = s.written().length
        await recover(s.deps)
        const expected =
          mode === 'matched'
            ? [
                {
                  kind: 'tool_update',
                  body: {
                    callKey: 'k1',
                    summary: { status: 'failed' },
                    ref: { nativeTurnId: 'turn_1' },
                  },
                },
                message('tail', 'done'),
                END,
              ]
            : [gap, END]
        expect(s.spool.pending('s1').slice(from)).toMatchObject(expected)
        expect(s.written().filter((e) => e.kind === 'approval_resolved')).toHaveLength(1)
        expect(s.written().filter((e) => e.kind === 'tool_call')).toHaveLength(2)
      },
    )
    it('范围已落盘、引用仍在等待时按原范围恢复绑定', async () => {
      const events: DriverEvent[] = []
      const s = await interrupted('delivered', events)
      await s.add(enabled)
      await s.add(calls('a'))
      await s.add({
        kind: 'tool_scope',
        body: { threadId: 'n1', scopeId: 'scope', turnIds: ['native'] },
      })
      const row = activity('a', 'failed')
      row.ref = { ...row.ref, state: 'confirmed', nativeTurnId: 'native', bindingVersion: 2 }
      events.push(started, row, ...phrase('after', 'finished'))
      await recover(s.deps)
      expect(s.spool.pending('s1').slice(3)).toMatchObject([
        {
          kind: 'tool_update',
          body: {
            callKey: 'a',
            summary: { status: 'failed' },
            ref: { state: 'confirmed', nativeTurnId: 'native', bindingVersion: 2 },
          },
        },
        message('after', 'finished'),
        END,
      ])
    })
    it('先交给驱动但派活标记未推进，按原指令成功结果补启用，确认清队后不退回未知', async () => {
      const s = await interrupted('attempting')
      await s.commands.finish('c1', { ok: true, result: { nativeSessionId: 'n1' } })
      const spool = {
        ...s.spool,
        append: async (...args: Parameters<typeof s.spool.append>) => {
          if (args[1].kind === 'tool_tracking' && args[1].body.mode === 'incomplete')
            throw refused('storage_error')
          return s.spool.append(...args)
        },
      }
      await recover({ ...s.deps, spool })
      expect(s.written()).toEqual([enabled])
      await s.commands.ack('c1')
      await recover({ ...s.deps, commands: await openCommandStore(s.commandsDir) })
      expect(s.written()).toEqual([enabled, gap, END])
    })
    it('加载历史时进程退出，不能用已有半页证明末尾完整', async () => {
      const s = await interrupted('delivered', [
        started,
        ...phrase('m', 'first'),
        ...phrase('tail', 'second'),
        { type: 'error', code: 'adapter_exited', message: 'closed' },
      ])
      await s.add(enabled)
      await s.add(message('m', 'first'))
      await recover(s.deps)
      expect(s.written().slice(2)).toEqual([gap, END])
    })
    it('无审批和派活副作用，实际 ACP 重放按原顺序补一行工具和一条结论', async () => {
      const f = await fake({
        turns: [[say('old', 'earlier')], [say('m', 'first'), list, say('new', 'second')]],
      })
      const nativeSessionId = await talk(f, ['go', 'go'])
      const s = await machine()
      await s.mark({
        nativeSessionId,
        tracking: { commandId: 'c1', executionId: 'x', delivery: 'prepared' },
      })
      await s.runningTurns.advance('s1', 't1', 'attempting')
      await s.runningTurns.advance('s1', 't1', 'delivered')
      await s.spool.appendTracked('s1', { ...enabled, at, turnId: 't1', eventId: 'enabled' })
      await s.spool.appendTracked('s1', {
        ...message('m', 'first'),
        at,
        turnId: 't1',
        eventId: 'm',
      })
      const deps = { ...s.deps, drivers: { codex: driverOf(f) } }
      await recover(deps)
      await recover(deps)
      expect(s.spool.pending('s1').slice(2)).toMatchObject([
        {
          kind: 'tool_call',
          body: {
            summary: { status: 'succeeded' },
            ref: { itemId: 'tool-0', threadId: nativeSessionId, state: 'unavailable' },
          },
        },
        message('new', 'second'),
        END,
      ])
      const methods = await methodsSeen(f)
      expect(methods.filter((m) => m === 'session/prompt')).toHaveLength(2)
      expect(methods.filter((m) => m === 'session/load')).toHaveLength(1)
    }, 30_000)
  })

  it('指令保存在内存时已得到中心确认，本机结果写入和清理都未成功也能继续收尾', async () => {
    const s = await interrupted('delivered')
    let ack: (() => Promise<void>) | undefined
    const recovery = createRecovery({
      ...s.deps,
      commands: {
        ...s.commands,
        async finish() {
          throw refused('storage_error')
        },
      },
      retryResult(_id, _result, settled) {
        ack = settled
      },
    })
    await recovery.start()
    expect(s.runningTurns.all()).toHaveLength(1)
    await ack!()
    s.clock.advance(5000)
    await vi.waitFor(() => expect(s.runningTurns.all()).toEqual([]))
    await recovery.stop()
    expect(s.written()).toEqual([enabled, gap, END])
  })
  it('交付后的恢复进度反复写满，不能把已持久化的审批答复退回未知', async () => {
    const s = await interrupted('delivered')
    await s.commands.begin('answer')
    const commands = await openCommandStore(s.commandsDir)
    await s.add(enabled)
    await s.add({
      kind: 'approval_resolved',
      eventId: 'answer',
      body: { approvalId: 'a', outcome: 'answered', optionId: 'yes' },
    })
    const spool = {
      ...s.spool,
      async retry() {
        throw refused('storage_error')
      },
    }
    await recover({ ...s.deps, commands, spool })
    expect(commands.get('answer')).toEqual({ state: 'done', result: { ok: true } })
    expect(s.runningTurns.all()).toHaveLength(1)
    await recover({ ...s.deps, commands })
    expect(s.written().slice(-2)).toEqual([gap, END])
  })
  it('原生回复到达但驱动交付写失败，中心先确认结果时只补一次收尾', async () => {
    const s = await machine()
    const prompt = vi.fn()
    const drivers = { codex: stub(async () => ({ ...empty(), prompt })) }
    const deps = { ...s.deps, drivers }
    const recovery = createRecovery(deps)
    await recovery.start()
    const records = {
      ...s.spool,
      append: async () => {
        throw refused('storage_error')
      },
    }
    const manager = createSessionManager({
      ...deps,
      recovery,
      records,
      live: { emit() {} },
      info: { emit() {} },
      idleMs: 60000,
    })
    await s.commands.begin('c1', 't1')
    let ack: (() => Promise<void>) | undefined
    await manager.prompt(
      {
        sessionId: 's1',
        turnId: 't1',
        text: 'go',
        agent: 'codex',
        cwd: '/',
        nativeSessionId: 'n1',
        options: {},
        lastSeq: 0,
        trackTools: true,
      },
      (f) => {
        ack = f
        return true
      },
      'c1',
    )
    expect(ack).toBeDefined()
    await s.clock.untilArmed(5000)
    s.clock.advance(5000)
    await vi.waitFor(() => expect(s.clock.armed(5000)).toBe(1))
    expect(s.runningTurns.all()).toHaveLength(1)
    await ack!()
    await s.clock.untilArmed(5000)
    s.clock.advance(5000)
    await vi.waitFor(() => expect(s.runningTurns.all()).toEqual([]))
    expect(prompt).toHaveBeenCalledOnce()
    expect(s.written()).toEqual([enabled, gap, END])
    await manager.stop()
  })

  it('重放发现可信冲突时保留已知结果，撤销既有引用，不补可疑尾部', async () => {
    const original = body('a', 'succeeded')
    const ref = {
      ...original.ref!,
      state: 'confirmed' as const,
      nativeTurnId: 'native',
      bindingVersion: 2,
    }
    const row = activity('a', 'succeeded')
    row.ref = { ...ref, state: 'conflict', bindingVersion: 3 }
    const s = await interrupted('delivered', [
      started,
      ...phrase('m', 'first'),
      row,
      ...phrase('tail', 'ignore'),
    ])
    await s.add(enabled)
    await s.add(message('m', 'first'))
    await s.add({ kind: 'tool_call', body: original })
    await s.add({
      kind: 'tool_scope',
      body: { threadId: 'n1', scopeId: 'scope', turnIds: ['native'] },
    })
    await s.add({ kind: 'tool_update', body: { ...original, ref } })
    await recover(s.deps)
    expect(s.spool.pending('s1').slice(5)).toMatchObject([
      {
        kind: 'tool_update',
        body: {
          callKey: 'a',
          summary: { status: 'succeeded' },
          ref: { state: 'conflict', nativeTurnId: 'native', bindingVersion: 3 },
        },
      },
      gap,
      END,
    ])
  })

  it('只有同文与可复用的工具号，既无消息也无原生回合证据', async () => {
    const s = await interrupted('delivered', [
      started,
      activity('a', 'failed'),
      ...phrase('tail', 'old'),
    ])
    await s.add(enabled)
    await s.add(calls('a'))
    await recover(s.deps)
    expect(s.spool.pending('s1').slice(2)).toMatchObject([
      { kind: 'tool_update', body: { callKey: 'a', summary: { status: 'unknown' } } },
      gap,
      END,
    ])
  })
  it('消息确认了回合，仍不能给两个未确认阶段的同号操作按顺序分配结果', async () => {
    const s = await interrupted('delivered', [
      started,
      ...phrase('m', 'first'),
      activity('a', 'failed'),
      activity('a'),
    ])
    await s.add(enabled)
    await s.add(message('m', 'first'))
    await s.add(calls('a'))
    const another = body('b')
    another.ref = { ...another.ref!, scopeId: 'second', itemId: 'item_a' }
    await s.add({ kind: 'tool_call', body: another })
    await recover(s.deps)
    expect(s.spool.pending('s1').slice(4)).toMatchObject([
      { kind: 'tool_update', body: { callKey: 'a', summary: { status: 'unknown' } } },
      { kind: 'tool_update', body: { callKey: 'b', summary: { status: 'unknown' } } },
      gap,
      END,
    ])
  })

  it('重号缺口已确认后中断，保留已知结果，后续调用和待审批只收尾一次', async () => {
    const s = await interrupted('delivered', [started, activity('a'), activity('b')])
    const failed = body('a', 'failed')
    await s.add(enabled)
    await s.add({ kind: 'tool_call', body: failed })
    await s.add({
      kind: 'tool_update',
      body: { ...failed, ref: { ...failed.ref!, state: 'conflict', bindingVersion: 2 } },
    })
    await s.add({ kind: 'tool_tracking', body: { mode: 'incomplete' } })
    await s.spool.applyAck({ type: 'records_ack', sessionId: 's1', ackedSeq: 4 }, [1, 2, 3, 4])
    await s.add(calls('b'))
    await s.runningTurns.addApproval('s1', 'card')
    await s.add({
      kind: 'approval_requested',
      callKey: 'b',
      body: {
        approvalId: 'card',
        toolKind: 'execute',
        title: 'Run',
        detail: {},
        options: [{ optionId: 'yes', kind: 'allow_once', label: 'allow' }],
      },
    })

    // 失效已落盘，结尾未写入，重启后仍要认出已确认清队的缺口。
    const spool = await openSpool(s.spoolDir)
    await recover({
      ...s.deps,
      spool: {
        ...spool,
        append: async (...args: Parameters<typeof spool.append>) => {
          if (args[1].kind === 'turn_end') throw refused('storage_error')
          return spool.append(...args)
        },
      },
    })
    expect(s.runningTurns.all()).toHaveLength(1)
    const before = spool.pending('s1')
    expect(before).toMatchObject([
      { seq: 5, ...calls('b') },
      { seq: 6, kind: 'approval_requested', callKey: 'b', body: { approvalId: 'card' } },
      {
        seq: 7,
        kind: 'tool_update',
        body: { callKey: 'b', summary: { status: 'unknown' }, ref: { state: 'unavailable' } },
      },
      { seq: 8, kind: 'approval_resolved', body: { approvalId: 'card', outcome: 'expired' } },
    ])
    const reopened = await openSpool(s.spoolDir)
    await recover({ ...s.deps, spool: reopened })
    expect(s.open).not.toHaveBeenCalled()
    expect(reopened.pending('s1')).toEqual([...before, expect.objectContaining({ seq: 9, ...END })])
    expect(s.runningTurns.all()).toEqual([])
  })
})
