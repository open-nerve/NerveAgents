// 会话管理的测试共用：真的存储、假的 agent、手动走的时钟
import { writeFile } from 'node:fs/promises'
import { expect, vi } from 'vitest'
import type {
  DurableRecord,
  LiveEvent,
  PromptParams,
  SessionOptions,
  SetOptionParams,
} from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import type { Clock } from '../../src/clock.js'
import { createAcpDriver } from '../../src/driver/acp/acp-driver.js'
import { AsyncQueue } from '../../src/driver/async-queue.js'
import type { AgentDriver, DriverEvent, DriverSession } from '../../src/driver/types.js'
import type { Fields, Logger } from '../../src/log.js'
import {
  createSessionManager,
  type RecordSink,
  type SessionManager,
  type SessionManagerDeps,
} from '../../src/session/session-manager.js'
import { openRunningTurns, type RunningTurns } from '../../src/store/running-turns.js'
import { openSpool } from '../../src/store/spool.js'
import * as driverHelpers from '../driver/helpers.js'
import { fake, profileOf, slow, type Fake } from '../driver/helpers.js'
import type { Scenario } from '../fake-agent/scenario.js'
import * as storeHelpers from '../store/helpers.js'

export const IDLE_MS = 600_000
export const GRACE_MS = 10_000
export const RETRY_MS = 5000

const running: { manager: SessionManager; f: Fake }[] = []

export async function cleanup(): Promise<void> {
  const all = running.splice(0)
  await Promise.all(all.map(({ manager }) => manager.stop()))
  // stop 返回时就该没了，不等
  for (const { f } of all) await noAdapters(f)
  await driverHelpers.cleanup()
  await storeHelpers.cleanup()
}

/** 这一刻假 agent 起过的适配器一个都不在 */
export async function noAdapters(f: Fake): Promise<void> {
  expect(await driverHelpers.adaptersOf(f)).toEqual([])
}

/** 只有 `advance` 才往前走的时钟 */
export function manualClock() {
  let now = Date.parse('2026-12-28T00:00:00.000Z')
  let timers: { at: number; ms: number; run: () => void }[] = []
  const clock: Clock = {
    now: () => now,
    monotonic: () => now + 0.4,
    after(ms, run) {
      const timer = { at: now + ms, ms, run }
      timers.push(timer)
      return () => (timers = timers.filter((other) => other !== timer))
    },
  }
  const armed = (ms: number) => timers.filter((timer) => timer.ms === ms).length
  return {
    ...clock,
    armed,
    /** 还有几个定时器 */
    pending: () => timers.length,
    /** 等到有一个这么长的定时器 */
    untilArmed: (ms: number) => vi.waitFor(() => expect(armed(ms)).toBeGreaterThan(0), slow),
    advance(ms: number) {
      const end = now + ms
      for (;;) {
        const [next] = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)
        if (!next) break
        now = next.at
        timers = timers.filter((timer) => timer !== next)
        next.run()
      }
      now = end
    },
  }
}

type Options = {
  /** 接着用别的会话管理留下的假 agent */
  fake?: Fake
  limitBytes?: number
  /** 换掉或者包一层：写记录、回合标记、驱动 */
  records?: (spool: RecordSink) => RecordSink
  marks?: (marks: RunningTurns) => RunningTurns
  driver?: (driver: AgentDriver) => AgentDriver
  /** 不给的话，什么目录都能用 */
  checkDir?: SessionManagerDeps['checkDir']
}

type Info = { title?: string; options?: SessionOptions }

/** 驱动交出来的会话都记下来 */
function watched(driver: AgentDriver, opened: DriverSession[]): AgentDriver {
  return {
    ...driver,
    async open(input) {
      const session = await driver.open(input)
      opened.push(session)
      return session
    },
  }
}

export async function start(scenario: Scenario = {}, opts: Options = {}) {
  const f = opts.fake ?? (await fake(scenario))
  const spoolDir = await storeHelpers.tempDir()
  const marksDir = await storeHelpers.tempDir()
  const { limitBytes } = opts
  const spool = await openSpool(spoolDir, limitBytes === undefined ? {} : { limitBytes })
  const marks = await openRunningTurns(marksDir)
  const clock = manualClock()
  const live: { turnId: string; event: LiveEvent }[] = []
  const info: Info[] = []
  const logs: { level: string; message: string; fields: Fields }[] = []
  const opened: DriverSession[] = []
  const write =
    (level: string) =>
    (message: string, fields: Fields = {}) =>
      void logs.push({ level, message, fields })
  const log: Logger = { info: write('info'), warn: write('warn'), error: write('error') }
  const base = createAcpDriver(profileOf(f))
  const manager = createSessionManager({
    drivers: { codex: watched(opts.driver?.(base) ?? base, opened) },
    checkDir: opts.checkDir ?? ((path) => Promise.resolve({ resolvedPath: path })),
    records: opts.records?.(spool) ?? spool,
    runningTurns: opts.marks?.(marks) ?? marks,
    // 交出去的都要合协议
    live: {
      emit(sessionId, turnId, event) {
        parseEdgeToCenter(JSON.stringify({ type: 'live', sessionId, turnId, event }))
        live.push({ turnId, event })
      },
    },
    info: {
      emit(sessionId, changed) {
        parseEdgeToCenter(JSON.stringify({ type: 'session_info', sessionId, ...changed }))
        info.push(structuredClone(changed))
      },
    },
    clock,
    idleMs: IDLE_MS,
    log,
  })
  running.push({ manager, f })

  let turns = 0
  const known: { native: string | null } = { native: null }
  const params = (over: Partial<PromptParams> = {}): PromptParams => ({
    sessionId: 's1',
    turnId: `t${++turns}`,
    text: 'go',
    agent: 'codex',
    cwd: f.dir,
    nativeSessionId: known.native,
    options: {},
    lastSeq: 0,
    ...over,
  })
  const records = (turnId?: string): DurableRecord[] =>
    spool.pending('s1').filter((record) => turnId === undefined || record.turnId === turnId)

  /** 发一条消息，返回回合编号 */
  async function prompt(over: Partial<PromptParams> = {}): Promise<string> {
    const p = params(over)
    known.native = (await manager.prompt(p)).nativeSessionId
    return p.turnId
  }

  /** 等到有这么一条记录 */
  async function recorded<K extends DurableRecord['kind']>(kind: K, turnId = `t${turns}`) {
    return vi.waitFor(() => {
      const found = records(turnId).findLast((record) => record.kind === kind)
      if (!found) throw new Error(`no ${kind} for ${turnId}`)
      return found as Extract<DurableRecord, { kind: K }>
    }, slow)
  }

  /** 等回合结束，检查它的记录前后完整，返回去掉编号和时间的内容 */
  async function ended(turnId = `t${turns}`) {
    await recorded('turn_end', turnId)
    const all = records()
    expect(all.map((r) => r.seq)).toEqual(all.map((r) => r.seq).sort((a, b) => a - b))
    const mine = records(turnId)
    expect(mine.filter((r) => r.kind === 'turn_end')).toHaveLength(1)
    expect(mine.at(-1)!.kind).toBe('turn_end')
    const approvals = (kind: DurableRecord['kind']) =>
      mine.flatMap((r) => (r.kind === kind && 'approvalId' in r.body ? [r.body.approvalId] : []))
    expect(approvals('approval_resolved').sort()).toEqual(approvals('approval_requested').sort())
    return mine.map((r) => ({ kind: r.kind, body: r.body }))
  }

  return {
    f,
    driver: base,
    manager,
    spool,
    spoolDir,
    marks,
    marksDir,
    clock,
    live,
    info,
    logs,
    opened,
    known,
    params,
    prompt,
    records,
    recorded,
    ended,
    /** agent 收到过几条消息 */
    sent: async () => (await f.log()).filter((e) => e.method === 'session/prompt').length,
    /** 换剧本，之后起的适配器才用 */
    rescript: (next: Scenario) => writeFile(f.env.FAKE_AGENT_SCENARIO!, JSON.stringify(next)),
    setOption: (over: Partial<SetOptionParams>) =>
      manager.setOption({
        sessionId: 's1',
        agent: 'codex',
        cwd: f.dir,
        nativeSessionId: known.native ?? '',
        options: {},
        option: 'model',
        value: 'fake-small',
        ...over,
      }),
    /** 故障过后会话还能用：再发一条，正常完成，没有留下标记 */
    async expectWorks() {
      const turnId = await prompt()
      const end = (await ended(turnId)).at(-1)!
      expect(end.body).toMatchObject({ reason: 'completed' })
      await vi.waitFor(() => expect(marks.all()).toEqual([]), slow)
      expect(records().filter((r) => r.kind === 'turn_end')).toHaveLength(
        new Set(records().map((r) => r.turnId)).size,
      )
    },
  }
}

export type Started = Awaited<ReturnType<typeof start>>

/** 按 offset 把实时片段盖在一起 */
export function liveTexts(live: { event: LiveEvent }[]): Record<string, string> {
  const texts: Record<string, string> = {}
  for (const { event } of live) {
    if (event.kind !== 'message_delta') continue
    const before = texts[event.messageId] ?? ''
    expect(event.offset).toBeLessThanOrEqual(before.length)
    texts[event.messageId] = before.slice(0, event.offset) + event.text
  }
  return texts
}

/** 最近起的那个适配器的进程号 */
export const adapterPid = async (f: Fake) => (await f.log()).at(-1)!.pid

/** 等到适配器退出了，而且驱动也知道了：这之后改选项一定报 adapter_exited */
export async function untilLost(f: Fake, session: DriverSession): Promise<void> {
  const pid = await adapterPid(f)
  await vi.waitFor(async () => expect(await driverHelpers.alive(pid)).toBe(false), slow)
  await expect(session.setOption('mode', 'agent')).rejects.toMatchObject({ code: 'adapter_exited' })
}

type Turn = (session: StubSession, text: string) => void
type StubSession = DriverSession & { push(event: DriverEvent): void; end(): void }

/** 不起进程的驱动，用来造假 agent 演不出来的情况。收到消息时执行 `turn` */
export function stubDriver(turn: Turn): AgentDriver {
  const options: SessionOptions = { model: null, effort: null, mode: null }
  return {
    blockedCommands: [],
    detect: () => Promise.reject(new Error('not used')),
    listOptions: () => Promise.resolve(options),
    open() {
      const events = new AsyncQueue<DriverEvent>()
      const session: StubSession = {
        nativeSessionId: 'native-1',
        options,
        events,
        push: (event) => events.push(event),
        end: () => events.end(),
        prompt: (text) => turn(session, text),
        cancel: () => events.push({ type: 'turn_end', reason: 'cancelled' }),
        answerApproval: () => {},
        setOption: () => Promise.resolve(options),
        close: () => Promise.resolve(events.end()),
      }
      return Promise.resolve(session)
    },
    close: () => Promise.resolve(),
  }
}

export { slow }
