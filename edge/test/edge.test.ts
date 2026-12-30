import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { checkDir } from '../src/checkdir.js'
import { describeCrash } from '../src/cli/run.js'
import type { EdgeConfig } from '../src/config/config.js'
import { runEdge } from '../src/edge.js'
import { openCommandStore } from '../src/store/commands.js'
import { hashPrompt, openRunningTurns, type RunningTurn } from '../src/store/running-turns.js'
import { openSpool } from '../src/store/spool.js'
import {
  alive,
  adaptersOf,
  cleanup as endAgents,
  expectNoAdapters,
  fake,
  methodsSeen,
  openOn,
} from './driver/helpers.js'
import {
  activeGeneration,
  buildProgram,
  configOf,
  cleaning,
  CREDENTIAL,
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
import { cleanup as closeCenters, memoryLog, watchSockets } from './link/helpers.js'
import { manualClock, noAdapters, RETRY_MS } from './session/helpers.js'
import { cleanup as removeDirs, fileHandlePrototype, ioError } from './store/helpers.js'

vi.mock('../src/checkdir.js', { spy: true })

type ManualClock = ReturnType<typeof manualClock>
const edges: { stop(): Promise<void>; clock: ManualClock | undefined }[] = []

/** 测试停在半路的话，没有人再拨它的时钟，停止要等的就等不到头 */
async function stopEdge({ stop, clock }: (typeof edges)[number]): Promise<void> {
  const seen = watching(stop())
  await vi.waitFor(() => {
    clock?.advance(1000)
    expect(seen.over).toBe(true)
  }, cleaning)
}

afterEach(() =>
  doAll(
    endPrograms,
    () => vi.restoreAllMocks(),
    // 先断开，停止就不用等确认
    closeCenters,
    () => Promise.all(edges.splice(0).map(stopEdge)),
    endAgents,
    removeDirs,
  ),
)

const UNKNOWN = { ok: false, error: { code: 'command_result_unknown' } }
const REVOKED = { type: 'hello_rejected', reason: 'credential_invalid', message: 'x' } as const

async function setUp(scenario: Scenario = {}) {
  const f = await fake(scenario)
  const desk = await openDesk()
  const config = configOf(f, desk.url)
  await activeGeneration(config)
  return { f, desk, config }
}

async function launch(config: EdgeConfig, clock?: ManualClock) {
  const { log, lines } = memoryLog()
  const edge = await runEdge(config, {
    generation: await activeGeneration(config),
    log,
    ...(clock && { clock }),
  })
  edges.push({ stop: edge.stop, clock })
  return { ...edge, lines }
}

/** 上次的程序在一个回合的中途没了 */
async function leaveTurn(config: EdgeConfig, over: Partial<RunningTurn> = {}): Promise<void> {
  const marks = await openRunningTurns(stateDir(config, 'turns'))
  await marks.mark('s1', {
    ...{ turnId: 't1', agent: 'codex', cwd: config.allowedRoots[0]!, nativeSessionId: 'n1' },
    ...{ options: {}, lastSeq: 0, promptHash: hashPrompt('go') },
    ...over,
  })
}

/** 上次的程序做一条指令的中途没了 */
async function leaveCommand(config: EdgeConfig, commandId: string): Promise<void> {
  await (await openCommandStore(stateDir(config, 'commands'))).begin(commandId)
}

/** `work` 现在做完了没有 */
function watching(work: Promise<unknown>) {
  const seen = { over: false }
  void work.then(() => (seen.over = true))
  return seen
}

/** 已经能做的都做了 */
const turnOfLoop = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('the start', { timeout: 60_000 }, () => {
  it('connects only after the recovery; the agents are looked at meanwhile', async () => {
    const { f, desk, config } = await setUp({ turns: [[say('m1', 'x')]] })
    const nativeSessionId = await talk(f, ['go'])
    const elsewhere = await openOn(f, { nativeSessionId })
    await leaveTurn(config, { nativeSessionId })
    const sockets = watchSockets()
    const clock = manualClock()
    const edge = await launch(config, clock)
    expect(edge.status()).toEqual({
      ...{ link: 'connecting', recovering: true, runningTurns: 0, waitingRecords: 0 },
      damaged: { spool: 0, commands: 0, turns: 0 },
    })
    // 会话在别处开着，恢复还在等
    await clock.untilArmed(1000)
    await vi.waitFor(() => {
      expect(edge.status().agents).toMatchObject([{ kind: 'codex', installed: true }])
    }, patient)
    expect(edge.status().recovering).toBe(true)
    expect(sockets.all).toEqual([])
    sockets.stop()

    await elsewhere.close()
    clock.advance(1000)
    const peer = await desk.serve()
    expect(await peer.heard('machine_status')).toMatchObject({ agents: [{ kind: 'codex' }] })
    await desk.recorded('turn_end')
    expect(desk.kept().map(({ kind }) => kind)).toEqual(['agent_message', 'turn_end'])
    await vi.waitFor(() => {
      expect(edge.status()).toMatchObject({ link: 'online', recovering: false, waitingRecords: 0 })
    }, patient)
    // 两次准备，恢复试了两次，检测一次
    const starts = (await methodsSeen(f)).filter((method) => method === 'initialize')
    expect(starts).toHaveLength(5)
  })

  it('keeps the state of each machine id to itself, in directories of its own', async () => {
    const { desk, config } = await setUp()
    await leaveTurn(config)
    await leaveCommand(config, 'c1')
    const spool = await openSpool(stateDir(config, 'spool'))
    const body = { text: 'of the old machine' }
    const at = '2026-12-28T00:00:00.000Z'
    await spool.append('s1', { kind: 'agent_message', turnId: 't1', nativeId: 'm1', at, body })

    const now = { ...config, machineId: 'm2' }
    const edge = await launch(now)
    const peer = await desk.serve('c1')
    expect(await peer.heard('commands_state')).toMatchObject({ seen: [], unseen: ['c1'] })
    expect(edge.status().waitingRecords).toBe(0)
    expect(desk.raw()).toEqual([])
    expect(await readdir(stateDir(config, 'turns'))).toEqual(['s1.json'])
    const dirs = ['..', '.', 'spool', 'commands', 'turns'].map((name) => stateDir(now, name))
    for (const dir of dirs) expect((await stat(dir)).mode & 0o777).toBe(0o700)
  })

  it('goes on with damaged files, and counts them', async () => {
    const { desk, config } = await setUp()
    for (const [name, file] of [
      ['spool', 's1.jsonl'],
      ['commands', 'c1.json'],
      ['turns', 's1.json'],
    ] as const) {
      await mkdir(stateDir(config, name), { recursive: true })
      await writeFile(stateDir(config, name, file), '{"secret"\n', { mode: 0o600 })
    }
    const edge = await launch(config)
    const peer = await desk.serve('c1', 'c2')
    // 在连上之前就写下了，下次启动也还知道
    expect(await readJson(stateDir(config, 'commands', 'c1.json'))).toMatchObject({ state: 'done' })
    const { seen, unseen } = await peer.heard('commands_state')
    expect(seen).toMatchObject([{ commandId: 'c1', ...UNKNOWN }])
    expect(unseen).toEqual(['c2'])
    const damaged = { spool: 1, commands: 1, turns: 1 }
    expect(edge.status()).toMatchObject({ link: 'online', damaged })
    expect(edge.lines.filter(({ level }) => level === 'warn')).toEqual([
      { level: 'warn', message: 'damaged files found', fields: damaged },
    ])
  })

  it('is completed even if the disk is full, and the next one does the rest', async () => {
    const { desk, config } = await setUp()
    await leaveTurn(config)
    await leaveCommand(config, 'c1')
    const write = vi.spyOn(await fileHandlePrototype(), 'write')
    write.mockRejectedValue(ioError('ENOSPC'))
    const first = await launch(config)
    const peer = await desk.serve('c1')
    expect((await peer.heard('commands_state')).seen).toMatchObject([UNKNOWN])
    expect(first.status()).toMatchObject({ link: 'online', recovering: false, waitingRecords: 0 })
    await first.stop()
    expect(await readdir(stateDir(config, 'turns'))).toEqual(['s1.json'])

    write.mockRestore()
    await launch(config)
    await desk.serve()
    await desk.recorded('turn_end')
    expect(desk.kept().map(({ kind }) => kind)).toEqual(['notice', 'turn_end'])
    expect(await readdir(stateDir(config, 'turns'))).toEqual([])
  })

  it.each(['retry', 'ack'] as const)(
    'reports the known prompt result when only that write failed, keeping the mark until %s',
    async (settle) => {
      const { f, desk, config } = await setUp({ turns: [[say('m1', 'first')]] })
      const nativeSessionId = await talk(f, ['go'])
      const commandId = 'command1'
      const turnId = 'turn1'
      const commands = stateDir(config, 'commands')
      const marks = stateDir(config, 'turns')
      await (await openCommandStore(commands)).begin(commandId, turnId)
      await leaveTurn(config, { turnId, nativeSessionId })
      const clock = manualClock()
      desk.confirming = false
      vi.spyOn(await fileHandlePrototype(), 'write').mockRejectedValueOnce(ioError('ENOSPC'))
      await launch(config, clock)
      const peer = await desk.serve(commandId)
      const result = { ok: true, result: { nativeSessionId } }
      expect((await peer.heard('commands_state')).seen).toEqual([{ commandId, ...result }])
      expect(await desk.recorded('turn_end', turnId)).toMatchObject({
        body: { reason: 'interrupted' },
      })
      expect(await readdir(marks)).toEqual(['s1.json'])
      expect(await readJson(join(commands, `${commandId}.json`))).toMatchObject({
        state: 'running',
        turnId,
      })
      if (settle === 'retry') clock.advance(RETRY_MS)
      else peer.send({ type: 'command_result_ack', commandId })
      await vi.waitFor(async () => expect(await readdir(marks)).toEqual([]), patient)
      if (settle === 'retry') {
        expect((await openCommandStore(commands)).get(commandId)).toEqual({ state: 'done', result })
      } else {
        expect(clock.armed(RETRY_MS)).toBe(0)
        await vi.waitFor(async () => expect(await readdir(commands)).toEqual([]), patient)
      }
    },
  )

  it.each([false, true])(
    'when no write worked the mark survives even if acknowledged (%s)',
    async (ack) => {
      const { f, desk, config } = await setUp({ turns: [[say('m1', 'first')]] })
      const nativeSessionId = await talk(f, ['go'])
      const commandId = 'c1'
      await (await openCommandStore(stateDir(config, 'commands'))).begin(commandId, 't1')
      await leaveTurn(config, { nativeSessionId })
      desk.confirming = ack
      const write = vi
        .spyOn(await fileHandlePrototype(), 'write')
        .mockRejectedValue(ioError('ENOSPC'))
      const first = await launch(config)
      const peer = await desk.serve(commandId)
      const seen = [{ commandId, ok: true, result: { nativeSessionId } }]
      expect((await peer.heard('commands_state')).seen).toEqual(seen)
      if (ack) {
        await vi.waitFor(
          async () => expect(await readdir(stateDir(config, 'commands'))).toEqual([]),
          patient,
        )
      }
      await first.stop()
      expect(await readdir(stateDir(config, 'turns'))).toEqual(['s1.json'])
      write.mockRestore()
      desk.confirming = true
      await launch(config)
      const next = ack ? await desk.serve() : await desk.serve(commandId)
      expect((await next.heard('commands_state')).seen).toEqual(ack ? [] : seen)
      expect(desk.kept().map(({ kind }) => kind)).toEqual(['agent_message', 'turn_end'])
    },
  )
})

describe('what the center sends', { timeout: 60_000 }, () => {
  it('gets to the part that handles it, also after a new connection', async () => {
    const title: Step = { do: 'title', title: 'About birds' }
    const turn = [title, say('m1', 'Looking.'), gate('more'), say('m2', 'Done.')]
    const { f, desk, config } = await setUp({ turns: [turn] })
    const edge = await launch(config)
    const first = await desk.serve()
    first.send({ type: 'watch', sessionId: 's1', on: true })
    const prompt = desk.prompt(first, f, { text: 'a question' })
    expect(await desk.result(prompt)).toMatchObject({ ok: true })
    expect(edge.status().runningTurns).toBe(1)
    await vi.waitFor(() => {
      const live = first.received.filter((m) => m.type === 'live')
      expect(JSON.stringify(live)).toContain('Looking.')
    }, patient)
    expect(await first.heard('session_info')).toMatchObject({ sessionId: 's1' })

    first.cut()
    await vi.waitFor(() => expect(edge.status().link).toBe('connecting'), patient)
    expect(edge.status().problem).toMatch(/lost/)
    await writeFile(join(f.dir, 'more'), '')
    await vi.waitFor(() => {
      expect(edge.status()).toMatchObject({ runningTurns: 0, waitingRecords: 3 })
    }, patient)

    const second = await desk.serve()
    await desk.recorded('turn_end')
    expect(desk.kept().map(({ kind }) => kind)).toEqual([
      ...['agent_message', 'agent_message', 'turn_end'],
    ])
    await second.heard('machine_status')
    await vi.waitFor(() => {
      const titles = second.received.flatMap((m) => (m.type === 'session_info' ? [m.title] : []))
      expect(titles).toContain('About birds')
    }, patient)
    // 确认过的都不留
    await vi.waitFor(async () => {
      expect(edge.status().waitingRecords).toBe(0)
      expect(await readdir(stateDir(config, 'commands'))).toEqual([])
    }, patient)
    expect(edge.status().problem).toBeUndefined()

    // 适配器还开着
    expect(await adaptersOf(f)).not.toEqual([])
    second.send({ type: 'session_gone', sessionId: 's1' })
    await expectNoAdapters(f)
    await vi.waitFor(async () => {
      expect(await readdir(stateDir(config, 'spool'))).toEqual([])
    }, patient)

    const logs = JSON.stringify(edge.lines)
    for (const secret of [CREDENTIAL, f.dir, 'question', 'Looking', 'birds']) {
      expect(logs).not.toContain(secret)
    }
  })

  it('a session is closed when it was idle for the time in the config', async () => {
    const { f, desk, config } = await setUp()
    const clock = manualClock()
    await launch({ ...config, idleMinutes: 2 }, clock)
    desk.prompt(await desk.serve(), f)
    await desk.recorded('turn_end')
    await clock.untilArmed(120_000)
    clock.advance(119_999)
    await turnOfLoop()
    expect(await adaptersOf(f)).not.toEqual([])
    clock.advance(1)
    await expectNoAdapters(f)
  })

  it('no result is sent on a connection before the center has asked', async () => {
    const { f, desk, config } = await setUp()
    await launch(config)
    const first = await desk.serve()
    await first.heard('commands_state')
    first.cut()
    const second = await vi.waitFor(() => desk.center.online(), patient)
    const checked = desk.command(second, 'check_dir', { path: f.dir })
    await vi.waitFor(async () => {
      const file = stateDir(config, 'commands', `${checked}.json`)
      expect(await readJson(file)).toMatchObject({ state: 'done' })
    }, patient)
    second.send({ type: 'commands_pending', commandIds: [] })
    await second.heard('commands_state')
    expect(await second.heard('command_result')).toMatchObject({ commandId: checked, ok: true })
    const types = second.received.map(({ type }) => type)
    expect(types.indexOf('command_result')).toBeGreaterThan(types.indexOf('commands_state'))
  })
})

describe('the stop', { timeout: 60_000 }, () => {
  /** 一个连着的程序，有个回合正在进行。中心从现在起不确认 */
  async function busy() {
    const clock = manualClock()
    const s = await setUp({ turns: [[say('m1', 'x'), NEVER]] })
    const edge = await launch(s.config, clock)
    const peer = await s.desk.serve()
    const prompt = s.desk.prompt(peer, s.f)
    await s.desk.result(prompt)
    s.desk.confirming = false
    return { ...s, edge, peer, clock }
  }

  it('ends the running turn, and waits until the center has confirmed that', async () => {
    const { f, desk, config, edge, peer } = await busy()
    const stopped = edge.stop()
    const seen = watching(stopped)
    expect(edge.stop()).toBe(stopped)
    const end = await desk.recorded('turn_end')
    expect(end.body).toMatchObject({ reason: 'interrupted' })
    await vi.waitFor(() => noAdapters(f), patient)
    await turnOfLoop()
    expect(seen.over).toBe(false)
    expect(peer.closed).toBeUndefined()
    // 停止期间也逐批确认，不能跳过可能带有拒收原因的前一份回执。
    for (const m of peer.received) {
      if (m.type === 'records' && m.sessionId === 's1')
        peer.send({ type: 'records_ack', sessionId: 's1', ackedSeq: m.records.at(-1)!.seq })
    }
    await stopped
    expect(await peer.ended()).toBe(1000)
    expect(edge.status()).toMatchObject({ link: 'connecting', runningTurns: 0, waitingRecords: 0 })
    expect(await readdir(stateDir(config, 'turns'))).toEqual([])
  })

  it('does not wait longer than 5 seconds for a center that is silent', async () => {
    const { f, desk, config, edge, peer, clock } = await busy()
    const stopped = edge.stop()
    const seen = watching(stopped)
    await desk.recorded('turn_end')
    await vi.waitFor(() => noAdapters(f), patient)
    await clock.untilArmed(5000)
    clock.advance(4999)
    await turnOfLoop()
    expect(seen.over).toBe(false)
    clock.advance(1)
    await stopped
    expect(await peer.ended()).toBe(1000)
    expect(edge.status().waitingRecords).toBeGreaterThan(0)

    // 下次启动再发，一条不多一条不少
    desk.confirming = true
    const next = await launch(config)
    await desk.serve()
    await vi.waitFor(() => expect(next.status().waitingRecords).toBe(0), patient)
    expect(desk.kept().map(({ kind }) => kind)).toEqual(['agent_message', 'turn_end'])
  })

  it('a directory that hangs is part of the 5 seconds', async () => {
    const s = await busy()
    let answer = () => {}
    vi.mocked(checkDir).mockImplementationOnce(
      (path) => new Promise((resolve) => (answer = () => resolve({ resolvedPath: path }))),
    )
    const checked = s.desk.command(s.peer, 'check_dir', { path: s.f.dir })
    await vi.waitFor(() => expect(checkDir).toHaveBeenCalledTimes(2), patient)
    const stopped = s.edge.stop()
    const seen = watching(stopped)
    await s.desk.recorded('turn_end')
    await s.clock.untilArmed(5000)
    s.clock.advance(3000)
    answer()
    // 它的结果还赶得上
    expect(await s.desk.result(checked)).toMatchObject({ ok: true })
    await s.clock.untilArmed(2000)
    s.clock.advance(1999)
    await turnOfLoop()
    expect(seen.over).toBe(false)
    s.clock.advance(1)
    await stopped
  })

  it('and may hang on', async () => {
    const { desk, config, f } = await setUp()
    const clock = manualClock()
    const edge = await launch(config, clock)
    const peer = await desk.serve()
    vi.mocked(checkDir)
      .mockClear()
      .mockReturnValueOnce(new Promise(() => {}))
    desk.command(peer, 'check_dir', { path: f.dir })
    await vi.waitFor(() => expect(checkDir).toHaveBeenCalled(), patient)
    const stopped = edge.stop()
    await clock.untilArmed(5000)
    clock.advance(5000)
    await stopped
    expect(await peer.ended()).toBe(1000)
  })

  it('breaks off a message that waits for its directory', async () => {
    const { f, desk, config } = await setUp()
    const edge = await launch(config, manualClock())
    const peer = await desk.serve()
    vi.mocked(checkDir)
      .mockClear()
      .mockReturnValueOnce(new Promise(() => {}))
    const prompt = desk.prompt(peer, f)
    await vi.waitFor(() => expect(checkDir).toHaveBeenCalled(), patient)
    await edge.stop()
    expect(await desk.result(prompt)).toMatchObject({ error: { code: 'command_undelivered' } })
  })

  it('works during the recovery: nothing is left running, and it never connects', async () => {
    const { f, config } = await setUp({ turns: [[say('m1', 'x')]], replayGapMs: 60_000 })
    const nativeSessionId = await talk(f, ['go'])
    await leaveTurn(config, { nativeSessionId })
    const sockets = watchSockets()
    const edge = await launch(config, manualClock())
    await vi.waitFor(async () => expect(await methodsSeen(f)).toContain('session/load'), patient)
    await edge.stop()
    await noAdapters(f)
    await turnOfLoop()
    expect(sockets.all).toEqual([])
    sockets.stop()
    expect(await readdir(stateDir(config, 'turns'))).toEqual(['s1.json'])
    expect(edge.status()).toMatchObject({ recovering: false, waitingRecords: 0 })
  })

  it('works from the first moment', async () => {
    const { f, config } = await setUp()
    await leaveTurn(config)
    const sockets = watchSockets()
    const edge = await launch(config, manualClock())
    await edge.stop()
    await noAdapters(f)
    await turnOfLoop()
    expect(sockets.all).toEqual([])
    sockets.stop()
    expect(await readdir(stateDir(config, 'turns'))).toEqual(['s1.json'])
  })

  it('a machine that has been removed stops its agents, and says why', async () => {
    const { f, config, desk, edge, peer, clock } = await busy()
    peer.cut()
    await vi.waitFor(() => expect(edge.status().link).toBe('connecting'), patient)
    clock.advance(1000)
    const again = await desk.center.greeted()
    again.send(REVOKED)
    await vi.waitFor(() => expect(edge.status().link).toBe('revoked'), patient)
    expect(edge.status().problem).toMatch(/has been removed/)
    await expectNoAdapters(f)
    await vi.waitFor(() => expect(edge.status().runningTurns).toBe(0), patient)
    // 没有什么会再动：不重连，也不再检测
    await vi.waitFor(() => expect(clock.pending()).toBe(0), patient)
    const left = (await openSpool(stateDir(config, 'spool'))).pending('s1')
    expect(left.at(-1)).toMatchObject({ kind: 'turn_end', body: { reason: 'interrupted' } })
    await edge.stop()
    expect(edge.status().link).toBe('revoked')
  })
})

describe('nerveagents-edge run', { timeout: 90_000 }, () => {
  let top: string
  let cli: string
  beforeAll(async () => {
    top = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-edge-')))
    cli = await buildProgram(top)
  }, 60_000)
  afterAll(() => rm(top, { recursive: true }))

  async function begin(scenario: Scenario = {}) {
    const s = await setUp(scenario)
    await writeHome(s.config)
    return { ...s, start: (nodeArgs?: string[]) => startProgram(cli, s.config.home, nodeArgs) }
  }

  /** 到第一个回合正在进行的时候 */
  async function busy() {
    const s = await begin({ turns: [[say('m1', 'x'), NEVER]] })
    const program = s.start()
    const peer = await s.desk.serve()
    await s.desk.result(s.desk.prompt(peer, s.f))
    return { ...s, program, peer }
  }

  it.each(['SIGTERM', 'SIGINT'] as const)('%s ends it normally', async (signal) => {
    const { f, desk, program } = await busy()
    program.child.kill(signal)
    expect(await program.exited).toEqual([0, null])
    expect((await desk.recorded('turn_end')).body).toMatchObject({ reason: 'interrupted' })
    await noAdapters(f)
    expect(program.stderr()).not.toContain(CREDENTIAL)
  })

  it('a second signal ends it at once', async () => {
    const { desk, program } = await busy()
    desk.confirming = false
    program.child.kill('SIGTERM')
    await desk.recorded('turn_end')
    program.child.kill('SIGINT')
    expect(await program.exited).toEqual([1, null])
  })

  it('a signal during the recovery ends it, too', async () => {
    const s = await begin({ turns: [[say('m1', 'x')]], replayGapMs: 60_000 })
    await leaveTurn(s.config, { nativeSessionId: await talk(s.f, ['go']) })
    const program = s.start()
    await vi.waitFor(async () => expect(await methodsSeen(s.f)).toContain('session/load'), patient)
    program.child.kill('SIGTERM')
    expect(await program.exited).toEqual([0, null])
    await noAdapters(s.f)
    expect(await readdir(stateDir(s.config, 'turns'))).toEqual(['s1.json'])
  })

  it('stays when the machine has been removed, until it is asked to end', async () => {
    const s = await begin()
    const program = s.start()
    const peer = await vi.waitFor(() => s.desk.center.greeted(), patient)
    peer.send(REVOKED)
    await vi.waitFor(() => {
      expect(program.logs()).toContainEqual(expect.objectContaining({ state: 'revoked' }))
    }, patient)
    await expectNoAdapters(s.f)
    // 没有别的事在做，也不能自己结束
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(program.child.exitCode).toBeNull()
    program.child.kill('SIGTERM')
    expect(await program.exited).toEqual([0, null])
  })

  it('a check of a directory that hangs does not keep it from ending', async () => {
    const own = await mkdtemp(join(top, 'hanging-'))
    const hanging = await buildProgram(own)
    const left = join(own, 'left')
    // 真的检查过 10 秒会被杀掉；程序先结束的话，它看到输入断了
    await writeFile(
      join(own, 'dist/checkdir-child.js'),
      `import { writeFileSync } from 'node:fs'
       process.stdin.on('end', () => writeFileSync(${JSON.stringify(left)}, '')).resume()`,
    )
    const s = await begin()
    const program = startProgram(hanging, s.config.home)
    const peer = await s.desk.serve()
    const checked = s.desk.command(peer, 'check_dir', { path: s.f.dir })
    await vi.waitFor(async () => {
      const file = stateDir(s.config, 'commands', `${checked}.json`)
      expect(await readJson(file)).toMatchObject({ state: 'running' })
    }, patient)
    program.child.kill('SIGTERM')
    expect(await program.exited).toEqual([0, null])
    await vi.waitFor(async () => expect(await readdir(own)).toContain('left'), patient)
  })

  type Breakage = (home: string, config: EdgeConfig) => Promise<unknown>
  it.each<[string, RegExp, Breakage]>([
    ['there is no config', /config\.json.*ENOENT/, (home) => rm(join(home, 'config.json'))],
    [
      'the config is not valid',
      /config\.json: serverUrl is missing/,
      (home) => writeFile(join(home, 'config.json'), JSON.stringify({ secret: CREDENTIAL })),
    ],
    ['there is no credential', /credential.*ENOENT/, (home) => rm(join(home, 'credential'))],
    [
      'a file is where a store has to be',
      /generation.*\n.*machines\/m1\/v2\/spool/,
      async (_, config) => {
        await mkdir(stateDir(config), { recursive: true })
        await rm(stateDir(config, 'spool'), { recursive: true })
        await writeFile(stateDir(config, 'spool'), '')
      },
    ],
    [
      'a file of a store cannot be read',
      /command file.*\n.*machines\/m1\/v2\/commands\/c1\.json/,
      async (_, config) => {
        await mkdir(stateDir(config, 'commands'), { recursive: true })
        // 指着自己的链接
        await symlink('c1.json', stateDir(config, 'commands', 'c1.json'))
      },
    ],
  ])('does not start if %s: exit code 2, and says what to do', async (_, reason, breakIt) => {
    const s = await begin()
    await breakIt(s.config.home, s.config)
    const program = s.start()
    expect(await program.exited).toEqual([2, null])
    const text = program.stderr()
    expect(text).toMatch(reason)
    expect(text).not.toContain(s.config.home)
    expect(text).toContain('NERVEAGENTS_HOME')
    expect(text).toMatch(/start it again/)
    expect(text).not.toContain(CREDENTIAL)
    // 给人看的话，不是日志，也没有调用栈
    expect(program.logs()).toEqual([])
    expect(text).not.toMatch(/\n\s+at /)
  })

  /** 起来以后运行 `code`，在第 4 行 */
  async function crashes(name: string, code: string) {
    const preload = join(top, `${name}.mjs`)
    await writeFile(
      preload,
      `const timer = setInterval(() => {
         if (process.listenerCount('uncaughtException') === 0) return
         clearInterval(timer)
         ${code}
       }, 5)`,
    )
    const program = (await begin()).start(['--import', preload])
    expect(await program.exited).toEqual([1, null])
    expect(program.stderr()).not.toContain('secret')
    return program.logs()
  }

  it.each([
    ['throw', 'throw new TypeError("a secret\\n    at secret")', 'TypeError'],
    ['rejection', 'void Promise.reject(new RangeError("a secret"))', 'RangeError'],
  ])('an uncaught error (%s): only its kind and where', async (_, code, kind) => {
    const last = (await crashes(kind, code)).at(-1)!
    expect(last).toMatchObject({ level: 'error', message: 'uncaught error', error: kind })
    expect(last.stack).toContain(`${kind}.mjs:4`)
  })

  it('an uncaught error without a stack, or a log that cannot be written: ends all the same', async () => {
    const error = 'Object.assign(new EvalError("a secret"), { stack: null })'
    expect((await crashes('no-stack', `throw ${error}`)).at(-1)).toMatchObject({
      message: 'uncaught error',
      error: 'EvalError',
    })
    await crashes('no-log', `process.stderr.write = () => { throw ${error} }; throw ${error}`)
  })
})

describe('the description of an uncaught error', () => {
  it('has the kind and the positions, whatever the message is', () => {
    for (const message of ['', 'secret', 'secret\n    at secret (x)', 'Error']) {
      const { error, stack } = describeCrash(new SyntaxError(message))
      expect(error).toBe('SyntaxError')
      expect(stack).toMatch(/^at .*edge\.test\.ts:\d+:\d+/)
      expect(stack).not.toContain('secret')
    }
  })

  it.each<[string, (error: Error) => unknown]>([
    ['its message was replaced', (error) => (error.message = 'another')],
    ['its message was cut to the first line', (error) => (error.message = 'a secret')],
    ['its message was emptied', (error) => (error.message = '')],
    ['something was added to its stack', (error) => (error.stack += '\nat secret\nsecret')],
    ['its name was changed', (error) => (error.name = 'a secret: name')],
    ['its stack is not a text', (error) => Object.assign(error, { stack: null })],
    ['its message is not a text', (error) => Object.assign(error, { message: { secret: 1 } })],
    [
      'it cannot be read',
      (error) =>
        Object.defineProperty(error, 'stack', {
          get() {
            throw new Error('a secret')
          },
        }),
    ],
  ])('has nothing of the message if %s', (_, change) => {
    const error = new Error('a secret\nsecret\n    at secret (x)')
    // 有人看过以后就定下来了
    expect(error.stack).toContain('secret')
    change(error)
    expect(JSON.stringify(describeCrash(error))).not.toContain('secret')
  })

  it('has no positions if they cannot be told from the message', () => {
    const error = new Error('a\n    at secret (file:///secret.js:1:2)')
    expect(error.stack).toContain('secret')
    error.message = 'another'
    expect(describeCrash(error)).toEqual({ error: 'Error', stack: undefined })
  })

  it('has nothing of what is not an error', () => {
    expect(describeCrash('a secret')).toEqual({ error: 'string', stack: undefined })
    expect(describeCrash(undefined)).toEqual({ error: 'undefined', stack: undefined })
  })
})

it(
  '执行进程等审批时，另两个只读进程可以停在本轮早先调用，心跳和答复照常',
  { timeout: 30000 },
  async () => {
    const { f, desk, config } = await setUp({
      turns: [
        [
          {
            do: 'tool',
            id: 'earlier',
            kind: 'read',
            titles: ['read'],
            status: 'completed',
            wire: {
              name: 'exec_command',
              rawInput: { command: 'sample' },
              rawOutput: { exit_code: 0 },
            },
          },
          { do: 'permission', title: 'check' },
          say('m1', 'done'),
        ],
      ],
    })
    // 只替换这次测试在临时目录里创建的 CLI。审批等仍走真实 Edge 连接与适配器。
    await writeFile(
      f.cliPath,
      String.raw`#!/usr/bin/env node
if(process.argv[2]==='--version'){console.log('codex-cli 0.179.0');process.exit()}
if(process.argv[2]!=='app-server'||process.argv[3]!=='--stdio')process.exit(2)
const fs=require('node:fs')
const root=__dirname
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params}=JSON.parse(line)
  const send=result=>process.stdout.write(JSON.stringify({id,result})+'\n')
  if(method==='initialize')return send({userAgent:'test/0.179.0 (Linux)'})
  if(method==='initialized')return
  if(method==='thread/read')return send({thread:{id:params.threadId,cwd:root,turns:[],historyMode:'paginated'}})
  if(method==='thread/turns/list')return send({data:[{id:'current',itemsView:'notLoaded',items:[]}],nextCursor:null})
  if(method!=='thread/items/read'||params.turnId!=='current'||params.itemIds[0]!=='earlier')process.exit(3)
  const watcher=fs.watch(root,()=>{
    if(!fs.existsSync(root+'/release'))return
    watcher.close()
    send({data:[{turnId:'current',item:{id:'earlier',type:'commandExecution',command:'sample',status:'completed',aggregatedOutput:'single-view',cwd:root}}]})
  })
  fs.writeFileSync(root+'/reading-'+process.pid,'')
})
`,
    )
    const edge = await launch(config)
    const peer = await desk.serve()
    await vi.waitFor(
      () =>
        expect(
          peer.received.some((m) => m.type === 'machine_status' && m.toolReaders?.length),
        ).toBe(true),
      patient,
    )
    const cmd = desk.prompt(peer, f, { trackTools: true })
    expect((await desk.result(cmd)).ok).toBe(true)
    const approval = await desk.recorded('approval_requested')
    if (approval.kind !== 'approval_requested') throw Error()
    const call = await vi.waitFor(() => {
      const latest = desk
        .raw()
        .findLast(
          (r) =>
            (r.kind === 'tool_update' || r.kind === 'tool_call') &&
            r.body.ref?.itemId === 'earlier' &&
            r.body.ref.state === 'confirmed',
        )
      if (!latest || (latest.kind !== 'tool_call' && latest.kind !== 'tool_update'))
        throw Error('no confirmed tool')
      return latest
    }, patient)
    const { ref, callKey } = call.body
    if (!ref) throw Error()
    const identity = { turnId: 't1', sessionId: 's1', callKey, bindingVersion: ref.bindingVersion }
    const ask = (requestId: string) =>
      peer.send({
        type: 'tool_detail_read',
        requestId,
        ...identity,
        ref,
        projectId: 'p',
        machineId: 'm1',
        phase: 'history',
        remainingMs: 8000,
        cwd: f.dir,
      })
    const readers = async () =>
      (await readdir(f.dir)).filter((p) => p.startsWith('reading-')).map((p) => Number(p.slice(8)))
    expect(await readers()).toEqual([])
    ask('one')
    ask('two')
    await vi.waitFor(async () => expect(await readers()).toHaveLength(2), patient)
    ask('three')
    expect(await peer.heard('tool_detail_result')).toMatchObject({
      requestId: 'three',
      ok: false,
      reason: 'busy',
    })
    const ponged = new Promise((resolve) => peer.ws.once('pong', resolve))
    peer.ws.ping()
    await ponged
    const answer = desk.command(peer, 'answer_approval', {
      sessionId: 's1',
      approvalId: approval.body.approvalId,
      optionId: 'yes',
    })
    expect((await desk.result(answer)).ok).toBe(true)
    await desk.recorded('approval_resolved')
    await desk.recorded('turn_end')
    await vi.waitFor(() => expect(edge.status().waitingRecords).toBe(0), patient)
    peer.send({ type: 'tool_detail_cancel', requestId: 'one', ...identity })
    const stillAlive = async () =>
      (await Promise.all((await readers()).map(alive))).filter(Boolean).length
    await vi.waitFor(async () => expect(await stillAlive()).toBe(1), patient)
    await writeFile(join(f.dir, 'release'), '')
    await vi.waitFor(
      () =>
        expect(peer.received.filter((m) => m.type === 'tool_detail_result')).toMatchObject([
          { requestId: 'three', reason: 'busy' },
          {
            requestId: 'two',
            ok: true,
            detail: { source: 'history', blocks: [{ text: 'sample' }, { text: 'single-view' }] },
          },
        ]),
      patient,
    )
    expect(await stillAlive()).toBe(0)
    expect(await readers()).toHaveLength(2)
    expect((await methodsSeen(f)).filter((m) => m === 'session/prompt')).toHaveLength(1)
    expect(JSON.stringify([desk.raw(), edge.lines])).not.toContain('single-view')
  },
)
