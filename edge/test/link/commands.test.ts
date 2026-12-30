import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  Command,
  CommandsState,
  EdgeToCenter,
  ErrorCode,
  OptionId,
  SessionOptions,
} from '@nerveagents/protocol'
import { parseCenterToEdge, parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { checkDir } from '../../src/checkdir.js'
import type { AgentDriver } from '../../src/driver/types.js'
import { EdgeError } from '../../src/errors.js'
import { createCommandHandler, type CommandHandler } from '../../src/link/commands.js'
import { createUplink } from '../../src/link/uplink.js'
import { createSessionManager, type SessionManager } from '../../src/session/session-manager.js'
import { openCommandStore, type CommandStore, type StoredResult } from '../../src/store/commands.js'
import { openRunningTurns } from '../../src/store/running-turns.js'
import { openSpool } from '../../src/store/spool.js'
import { commandWithDeadDirs, isAlive, makeDeadDir, stuckOn } from '../dead-dir/helpers.js'
import { IDLE_MS, manualClock, RETRY_MS, stubDriver } from '../session/helpers.js'
import { breakDir, cleanup, fileHandlePrototype, gate, ioError, tempDir } from '../store/helpers.js'
import { memoryLog, soon } from './helpers.js'

/** 用户写的字都带着它：消息、目录、选项的值。日志里不能有 */
const SECRET = 'written-by-the-user'
const TEXT = `do it, ${SECRET}`

const managers: SessionManager[] = []
const logs: unknown[] = []
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.stop()))
  await cleanup()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true })
  const text = JSON.stringify(logs.splice(0))
  expect(text).not.toContain(SECRET)
  // 不合协议的消息会让上行出错，它只记日志
  expect(text).not.toContain('"level":"error"')
})

const choice = (value: string) => ({ current: value, choices: [{ value, label: value }] })
const offered = (model: string): SessionOptions => ({
  model: choice(model),
  effort: null,
  mode: null,
})
const never = () => new Promise<never>(() => {})
const storageError = () => new EdgeError('storage_error', 'the disk is full')
const refused = (code: ErrorCode): StoredResult => ({
  ok: false,
  error: { code, message: expect.any(String) as string },
})
const OK: StoredResult = { ok: true }

type Session = Parameters<Parameters<typeof stubDriver>[0]>[0]

/** 等 `work`，但被叫停就不等了，和真的驱动一样 */
const unlessStopped = <T>(work: Promise<T>, signal?: AbortSignal) =>
  Promise.race([
    work,
    new Promise<never>((_, reject) =>
      signal?.addEventListener('abort', () => reject(signal.reason as Error)),
    ),
  ])

interface Agent {
  /** 打开会话、收到消息、改选项，按先后 */
  did: string[]
  session?: Session
  driver: AgentDriver
  /** 打开会话之前等它 */
  opening: Promise<unknown>
  listOptions(): Promise<SessionOptions>
}

/** 收到消息之后什么也不说，等测试来说 */
function silentAgent(): Agent {
  const base = stubDriver((session, text) => {
    agent.did.push(`prompt ${text}`)
    agent.session = session
  })
  const agent: Agent = {
    did: [],
    opening: Promise.resolve(),
    listOptions: () => Promise.resolve(offered('listed')),
    driver: {
      ...base,
      listOptions(cwd, signal) {
        agent.did.push(`list ${cwd}`)
        return unlessStopped(agent.listOptions(), signal)
      },
      async open(input) {
        agent.did.push(`open ${input.cwd}`)
        await unlessStopped(agent.opening, input.signal)
        const session = await base.open(input)
        return Object.assign(session, {
          setOption(id: OptionId, value: string) {
            agent.did.push(`set ${value}`)
            if (value === 'broken') return Promise.reject(new Error(SECRET))
            if (value === 'nope') {
              const { options } = session
              return Promise.reject(new EdgeError('option_invalid', 'not available', id, options))
            }
            const next = { ...session.options, [id]: choice(value) }
            return Promise.resolve(Object.assign(session, { options: next }).options)
          },
        })
      },
    },
  }
  return agent
}

interface Options {
  /** 接着用以前的程序留下的 */
  dir?: string
  /** 包一层真的存储 */
  store?: (real: CommandStore) => Partial<CommandStore>
  checkDir?: (path: string) => Promise<{ resolvedPath: string }>
}

/** 除了 agent 和网络都是真的。还没有连上 */
async function start(opts: Options = {}) {
  const dir = opts.dir ?? (await tempDir())
  const real = await openCommandStore(dir)
  const spool = await openSpool(await tempDir())
  const marks = await openRunningTurns(await tempDir())
  const clock = manualClock()
  const { log, lines } = memoryLog()
  logs.push(lines)
  const agent = silentAgent()
  const check = opts.checkDir ?? ((path: string) => Promise.resolve({ resolvedPath: path }))
  const sent: EdgeToCenter[] = []
  const watching: string[] = []
  const disk = { full: false }
  const connected = { yes: false }
  const orFull = <T>(run: () => Promise<T>) => (disk.full ? Promise.reject(storageError()) : run())
  const wrapped: CommandStore = { ...real, ...opts.store?.(real) }
  const store: CommandStore = {
    ...wrapped,
    begin: (...args) => orFull(() => wrapped.begin(...args)),
    finish: (...args) => orFull(() => wrapped.finish(...args)),
    ack: (...args) => orFull(() => wrapped.ack(...args)),
  }
  const uplink = createUplink({
    connection: {
      buffered: 0,
      drained: () => Promise.resolve(),
      send(m) {
        if (connected.yes) sent.push(parseEdgeToCenter(JSON.stringify(m)))
        return connected.yes
      },
    },
    spool,
    rewatch: (sessionId) => handler.rewatch(sessionId),
    isOpen: (sessionId) => sessions.isOpen(sessionId),
    clock,
    log,
  })
  const manager = createSessionManager({
    drivers: { codex: agent.driver },
    checkDir: check,
    records: uplink,
    live: uplink.live,
    info: uplink.info,
    runningTurns: marks,
    clock,
    idleMs: IDLE_MS,
    log,
  })
  managers.push(manager)
  const sessions: SessionManager = {
    ...manager,
    setWatching(sessionId, on) {
      watching.push(`${sessionId} ${on ? 'on' : 'off'}`)
      manager.setWatching(sessionId, on)
    },
  }
  const handler: CommandHandler = createCommandHandler({
    ...{ uplink, store, sessions, checkDir: check, clock, log },
  })

  /** 发给中心的结果，不管在哪种消息里。从上次问到现在的 */
  const said = (commandId: string) =>
    sent.flatMap((m) => {
      const all = m.type === 'commands_state' ? m.seen : m.type === 'command_result' ? [m] : []
      return all
        .filter((one) => one.commandId === commandId)
        .map(({ ok, result, error }): StoredResult => ({
          ...{ ok, ...(result && { result }), ...(error && { error }) },
        }))
    })
  let ids = 0
  const s = {
    ...{ dir, store: real, spool, marks, clock, lines, agent, sent, watching, disk },
    ...{ uplink, manager, handler, said },
    /** 连上了，中心还没有问 */
    dial() {
      connected.yes = true
      uplink.online(Symbol())
    },
    /** 连上，中心问起这些 */
    connect(...asked: string[]) {
      s.dial()
      handler.pending(asked)
    },
    cut() {
      connected.yes = false
      uplink.offline()
      handler.offline()
    },
    /** 收到一条指令，返回它的编号 */
    send<K extends Command['kind']>(
      kind: K,
      params: Extract<Command, { kind: K }>['params'],
      commandId = `c${++ids}`,
    ): string {
      const command = { type: 'command', commandId, kind, params }
      handler.received(parseCenterToEdge(JSON.stringify(command)) as Command)
      return commandId
    },
    /** 等到发出去了一个结果，不能有两个 */
    async result(commandId: string): Promise<StoredResult> {
      await vi.waitFor(() => expect(said(commandId)).not.toEqual([]), soon)
      expect(said(commandId)).toHaveLength(1)
      return said(commandId)[0]!
    },
    /** 断线再连上，中心问起这些。返回对账的答复，几条合在一起 */
    async again(...asked: string[]): Promise<Omit<CommandsState, 'type'>> {
      s.cut()
      sent.length = 0
      s.connect(...asked)
      await vi.waitFor(() => expect(sent.some((m) => m.type === 'commands_state')).toBe(true), soon)
      const all = sent.flatMap((m) => (m.type === 'commands_state' ? [m] : []))
      return {
        seen: all.flatMap((m) => m.seen),
        running: all.flatMap((m) => m.running),
        unseen: all.flatMap((m) => m.unseen),
      }
    },
    prompt: (turnId = 't1', sessionId = 's1', cwd = '/work') =>
      s.send('prompt', {
        ...{ sessionId, turnId, text: TEXT, agent: 'codex', cwd },
        ...{ nativeSessionId: null, options: {}, lastSeq: 0 },
      }),
    setOption: (value = 'small', cwd = '/work') =>
      s.send('set_option', {
        ...{ sessionId: 's1', agent: 'codex', cwd, nativeSessionId: 'native-1' },
        ...{ options: {}, option: 'model', value },
      }),
    cancel: (turnId = 't1') => s.send('cancel', { sessionId: 's1', turnId }),
    close: (sessionId = 's1') => s.send('close_session', { sessionId }),
    listOptions: (cwd = '/work') => s.send('list_options', { agent: 'codex', cwd }),
    /** 回合做完了 */
    end: () => agent.session!.push({ type: 'turn_end', reason: 'completed' }),
    /** agent 要一个审批，返回它的编号 */
    async approval(): Promise<string> {
      agent.session!.push({
        ...{ type: 'approval_requested', approvalNativeId: 'a1', toolKind: 'execute' },
        ...{ title: 'May I?', detail: {} },
        options: [{ optionId: 'yes', kind: 'allow_once', label: 'Yes' }],
      })
      return vi.waitFor(() => {
        const found = spool.pending('s1').find((record) => record.kind === 'approval_requested')
        if (found?.kind !== 'approval_requested') throw new Error('no approval')
        return found.body.approvalId
      }, soon)
    },
  }
  return s
}

/** 连上了，没有什么要对账的 */
async function online(opts?: Options) {
  const s = await start(opts)
  s.connect()
  return s
}

/** 一个回合在进行中 */
async function busy(opts?: Options) {
  const s = await online(opts)
  expect(await s.result(s.prompt())).toEqual({ ok: true, result: { nativeSessionId: 'native-1' } })
  return s
}

/** 事件循环转几圈，够把已经能做的都做完。只用来看有没有不该有的 */
async function idle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 1))
}

/** 第一次写 `begin` 要等到 `ready`。`begun` 是写过的，按先后 */
function slowBegin(ready: Promise<void>) {
  const begun: string[] = []
  const store = (real: CommandStore): Partial<CommandStore> => ({
    async begin(commandId, turnId) {
      begun.push(commandId)
      if (begun.length === 1) await ready
      return real.begin(commandId, turnId)
    },
  })
  return { begun, store }
}

/** 写结果要等到 `ready` */
const slowFinish = (ready: Promise<void>) => ({
  store: (real: CommandStore): Partial<CommandStore> => ({
    finish: (...args) => ready.then(() => real.finish(...args)),
  }),
})

describe('the result of a command', () => {
  it('has what the contract says for each kind', async () => {
    const s = await online({
      checkDir: (path) => Promise.resolve({ resolvedPath: `/real${path}` }),
    })
    const checked = s.send('check_dir', { path: '/work' })
    expect(await s.result(checked)).toEqual({ ok: true, result: { resolvedPath: '/real/work' } })
    expect(await s.result(s.listOptions())).toEqual({
      ok: true,
      result: { options: offered('listed') },
    })
    expect(await s.result(s.prompt())).toEqual({
      ok: true,
      result: { nativeSessionId: 'native-1' },
    })
    const approvalId = await s.approval()
    const answer = { sessionId: 's1', approvalId, optionId: 'yes' }
    expect(await s.result(s.send('answer_approval', answer))).toEqual(OK)
    expect(await s.result(s.setOption())).toEqual({
      ok: true,
      result: { options: offered('small') },
    })
    expect(await s.result(s.cancel())).toEqual(OK)
    expect(await s.result(s.close())).toEqual(OK)
    expect(s.agent.did).toEqual([
      ...['list /real/work', 'open /real/work', `prompt ${TEXT}`, 'set small'],
    ])
  })

  it('names what went wrong for each kind', async () => {
    const s = await online({
      checkDir: (path) =>
        path === '/work'
          ? Promise.resolve({ resolvedPath: path })
          : Promise.reject(new EdgeError('dir_not_found', 'not there')),
    })
    const missing = { ok: false, error: { code: 'dir_not_found', message: 'not there' } }
    expect(await s.result(s.send('check_dir', { path: '/gone' }))).toEqual(missing)
    expect(await s.result(s.listOptions('/gone'))).toEqual(missing)
    expect(await s.result(s.prompt('t1', 's1', '/gone'))).toEqual(missing)
    expect(await s.result(s.setOption('small', '/gone'))).toEqual(missing)
    // 会话管理里没有这个会话
    expect(await s.result(s.cancel())).toEqual(refused('no_turn_in_progress'))
    const answer = { sessionId: 's1', approvalId: 'a1', optionId: 'yes' }
    const pending = refused('approval_not_pending')
    expect(await s.result(s.send('answer_approval', answer))).toEqual(pending)
    expect(await s.result(s.close())).toEqual(OK)

    await s.result(s.prompt('t2'))
    expect(await s.result(s.prompt('t3'))).toEqual(refused('turn_in_progress'))
    expect(await s.result(s.cancel('t1'))).toEqual(refused('no_turn_in_progress'))
    expect(await s.result(s.send('answer_approval', answer))).toEqual(pending)
  })

  it('names the option that was refused, after the ones that can be chosen', async () => {
    const s = await online()
    const commandId = s.setOption('nope')
    expect(await s.result(commandId)).toEqual({
      ok: false,
      error: { code: 'option_invalid', message: 'not available', option: 'model' },
    })
    const types = s.sent.map((m) => m.type)
    expect(types.lastIndexOf('session_info')).toBeLessThan(types.indexOf('command_result'))
  })

  it('does not quote an error that nobody expected', async () => {
    const s = await online()
    expect(await s.result(s.setOption('broken'))).toEqual({
      ok: false,
      error: { code: 'internal', message: 'the edge program has failed to do this' },
    })
    expect(JSON.stringify(s.sent)).not.toContain(SECRET)
    expect(JSON.stringify(s.lines)).toContain('internal')
  })

  it.each(['retry', 'ack', 'new turn'])(
    'protects the first native id until the result is safe (%s)',
    async (how) => {
      let fail = true
      const s = await online({
        store: (real) => ({
          finish: (id, result) => (fail ? Promise.reject(storageError()) : real.finish(id, result)),
        }),
      })
      const commandId = s.prompt()
      expect(await s.result(commandId)).toEqual({
        ok: true,
        result: { nativeSessionId: 'native-1' },
      })
      const clear = vi.spyOn(s.marks, 'clear')
      s.end()
      await vi.waitFor(() => expect(s.manager.runningTurns()).toEqual([]), soon)
      expect(clear).not.toHaveBeenCalled()
      expect(s.marks.all()).toMatchObject([{ turnId: 't1', nativeSessionId: 'native-1' }])
      fail = false
      if (how === 'new turn') {
        // 中心已存好结果，确认比下一条消息来得晚
        const next = s.send('prompt', {
          ...{ sessionId: 's1', turnId: 't2', text: TEXT, agent: 'codex', cwd: '/work' },
          ...{ nativeSessionId: 'native-1', options: {}, lastSeq: 1 },
        })
        expect(await s.result(next)).toMatchObject({ ok: true })
      }
      if (how === 'retry') s.clock.advance(RETRY_MS)
      else s.handler.acked(commandId)
      await s.handler.stop()
      expect(clear).toHaveBeenCalledOnce()
      expect(s.marks.all().map((m) => m.turnId)).toEqual(how === 'new turn' ? ['t2'] : [])
    },
  )

  it('is stored first, then sent', async () => {
    const ready = gate()
    const s = await online(slowFinish(ready.opened))
    const commandId = s.prompt()
    await vi.waitFor(() => expect(s.agent.did).toHaveLength(2), soon)
    await idle()
    expect(s.said(commandId)).toEqual([])
    ready.open()
    await s.result(commandId)
    expect((await openCommandStore(s.dir)).unacked().map((one) => one.commandId)).toEqual([
      commandId,
    ])
  })

  it('is noted with the turn only when it is a message', async () => {
    const s = await online({ store: () => ({ finish: never }) })
    const all = [s.prompt(), s.cancel(), s.setOption()]
    await vi.waitFor(() => all.forEach((id) => expect(s.store.get(id)).toBeDefined()), soon)
    // 启动时的恢复靠它分辨：带着的一定是消息
    const left = (await openCommandStore(s.dir)).interrupted()
    expect(left.filter(({ turnId }) => turnId !== undefined)).toEqual([
      { commandId: 'c1', turnId: 't1' },
    ])
  })

  it('is forgotten when the center has confirmed it', async () => {
    const s = await online()
    const commandId = s.listOptions()
    await s.result(commandId)
    s.handler.acked(commandId)
    s.handler.acked('nobody')
    s.handler.acked('../x')
    await vi.waitFor(() => expect(s.store.unacked()).toEqual([]), soon)
  })
})

describe('a command that comes twice', () => {
  it('is carried out once, and answered again when it is done', async () => {
    const opened = gate()
    const s = await online({
      checkDir: (path) => opened.opened.then(() => ({ resolvedPath: path })),
    })
    const again = (commandId: string) => {
      const params = { sessionId: 's1', turnId: 't1', text: TEXT, cwd: '/work' }
      const rest = { agent: 'codex', nativeSessionId: null, options: {}, lastSeq: 0 } as const
      s.send('prompt', { ...params, ...rest }, commandId)
    }
    const commandId = s.prompt()
    again(commandId) // 还没有记下
    await vi.waitFor(() => expect(s.store.get(commandId)).toBeDefined(), soon)
    again(commandId) // 正在做
    await idle()
    opened.open()
    const first = await s.result(commandId)
    again(commandId)
    await vi.waitFor(() => expect(s.said(commandId)).toEqual([first, first]), soon)
    expect(s.agent.did).toEqual(['open /work', `prompt ${TEXT}`])
  })

  it('fails the same way again', async () => {
    const s = await online()
    const commandId = s.cancel()
    const first = await s.result(commandId)
    await s.result(s.prompt())
    // 现在有这个回合了，但是答案已经给过
    s.send('cancel', { sessionId: 's1', turnId: 't1' }, commandId)
    expect(s.said(commandId)).toEqual([first, first])
    expect(s.manager.runningTurns()).toHaveLength(1)
  })
})

describe('a command whose id cannot be the name of a file', () => {
  it.each(['../x', 'a b', 'x'.repeat(65)])('is refused, and forgotten: %s', async (commandId) => {
    const s = await busy()
    const logged = s.lines.length
    s.send('cancel', { sessionId: 's1', turnId: 't1' }, commandId)
    expect(await s.result(commandId)).toEqual(refused('invalid_request'))
    await idle()
    expect(s.manager.runningTurns()).toHaveLength(1)
    expect(s.clock.armed(RETRY_MS)).toBe(0)
    expect(s.lines.slice(logged)).toMatchObject([{ level: 'warn', fields: { kind: 'cancel' } }])
    expect(JSON.stringify(s.lines)).not.toContain(commandId)
    s.handler.acked(commandId)
    expect(await s.again(commandId)).toEqual({ seen: [], running: [], unseen: [commandId] })
    // 再发来就再答一次
    s.send('cancel', { sessionId: 's1', turnId: 't1' }, commandId)
    expect(await s.result(commandId)).toEqual(refused('invalid_request'))
  })
})

describe('commands of one session', () => {
  const slow = {
    'the check of the directory': () => {
      const ready = gate()
      const answer = (path: string) => ready.opened.then(() => ({ resolvedPath: path }))
      return { ready, opts: { checkDir: answer }, waits: false }
    },
    'noting the first': () => {
      const ready = gate()
      return { ready, opts: slowBegin(ready.opened), waits: true }
    },
  }

  describe.each(Object.entries(slow))('while %s is slow', (_, make) => {
    it('a cancel stops the message before it', async () => {
      const { ready, opts, waits } = make()
      const s = await online(opts)
      s.agent.opening = never()
      const prompted = s.prompt()
      const cancelled = s.cancel()
      if (waits) {
        await idle()
        expect(s.said(cancelled)).toEqual([])
        ready.open()
      }
      expect(await s.result(cancelled)).toEqual(OK)
      expect(await s.result(prompted)).toEqual(refused('no_turn_in_progress'))
      ready.open()
      await idle()
      expect(s.agent.session).toBeUndefined()
      expect(s.spool.pending('s1')).toEqual([])
    })

    it('the end of the session stops the message before it', async () => {
      const { ready, opts, waits } = make()
      const s = await online(opts)
      s.agent.opening = never()
      const prompted = s.prompt()
      const closed = s.close()
      if (waits) {
        await idle()
        expect(s.said(closed)).toEqual([])
        ready.open()
      }
      expect(await s.result(closed)).toEqual(OK)
      expect(await s.result(prompted)).toEqual(refused('no_turn_in_progress'))
      ready.open()
      await idle()
      expect(s.agent.session).toBeUndefined()
      expect(s.manager.isOpen('s1')).toBe(false)
      expect(s.marks.all()).toEqual([])
    })

    it('two changes of an option are made in their order', async () => {
      const { ready, opts } = make()
      const s = await online(opts)
      const first = s.setOption('first')
      const second = s.setOption('second')
      await idle()
      expect(s.agent.did).toEqual([])
      ready.open()
      expect(await s.result(second)).toEqual({ ok: true, result: { options: offered('second') } })
      expect(await s.result(first)).toEqual({ ok: true, result: { options: offered('first') } })
      expect(s.agent.did).toEqual(['open /work', 'set first', 'set second'])
    })

    it('a message comes after the change of an option before it', async () => {
      const { ready, opts } = make()
      const s = await online(opts)
      s.setOption()
      const prompted = s.prompt()
      await idle()
      expect(s.agent.did).toEqual([])
      ready.open()
      await s.result(prompted)
      expect(s.agent.did).toEqual(['open /work', 'set small', `prompt ${TEXT}`])
    })
  })

  it.each([
    ['online', false, false],
    ['after reconnecting', true, false],
    ['when saving the first result fails', true, true],
  ] as const)('report option changes in order %s', async (_, reconnect, fail) => {
    const release = gate()
    const s = await online({
      store: (real) => ({
        async finish(id, result) {
          if (id === first) {
            await release.opened
            if (fail) throw storageError()
          }
          await real.finish(id, result)
        },
      }),
    })
    const first = s.setOption('first')
    const second = s.setOption('second')
    await vi.waitFor(() => expect(s.agent.did).toContain('set second'), soon)
    // 等另一条指令写完。第一条的结果仍在写，不能让第二条先到中心，哪怕是通过对账。
    await s.result(s.listOptions())
    const state = reconnect ? await s.again(first, second) : undefined
    release.open()
    expect(await s.result(first)).toEqual({ ok: true, result: { options: offered('first') } })
    expect(await s.result(second)).toEqual({ ok: true, result: { options: offered('second') } })
    if (reconnect) expect(state).toEqual({ seen: [], running: [first, second], unseen: [] })
    const results = s.sent.flatMap((m) => (m.type === 'command_result' ? [m.commandId] : []))
    expect(results.filter((id) => id === first || id === second)).toEqual([first, second])
  })

  it('can cancel and close while the result of a change is still being stored', async () => {
    const release = gate()
    const s = await busy({
      store: (real) => ({
        async finish(id, result) {
          if (result.result?.options) await release.opened
          await real.finish(id, result)
        },
      }),
    })
    const held = s.setOption('first')
    const second = s.setOption('nope')
    await vi.waitFor(() => expect(s.agent.did).toContain('set nope'), soon)
    expect(await s.result(s.cancel())).toEqual(OK)
    expect(await s.result(s.close())).toEqual(OK)
    release.open()
    expect(await s.result(held)).toMatchObject(OK)
    expect(await s.result(second)).toMatchObject(refused('option_invalid'))
  })

  it.each(['online', 'reconnected', 'adapter closed'])(
    'reports newer options again after a slow result when %s',
    async (when) => {
      const writing = gate()
      const release = gate()
      const s = await busy({
        store: (real) => ({
          async finish(id, result) {
            if (result.result?.options) {
              writing.open()
              await release.opened
            }
            await real.finish(id, result)
          },
        }),
      })
      s.end()
      await vi.waitFor(() => expect(s.spool.pending('s1')).toHaveLength(1), soon)
      const commandId = s.setOption('small')
      await writing.opened
      // 驱动在指令结果写盘的这段时间又收到了 config_option_update
      const session = s.agent.session!
      const options = { ...offered('small'), mode: choice('ask') }
      const latest = { type: 'session_info', sessionId: 's1', options }
      Object.assign(session, { options })
      session.push({ type: 'options_changed', options })
      await vi.waitFor(() => expect(s.sent).toContainEqual(latest), soon)
      if (when === 'adapter closed') {
        session.end()
        await vi.waitFor(() => expect(s.manager.isOpen('s1')).toBe(false), soon)
      }
      if (when !== 'online') {
        expect((await s.again(commandId)).running).toEqual([commandId])
        await vi.waitFor(() => expect(s.sent).toContainEqual(latest), soon)
      }
      s.uplink.info.emit('s2', { options: offered('other') })
      s.uplink.info.emit('s1', { title: 'changed' })
      await vi.waitFor(() => expect(s.sent.at(-1)).toMatchObject({ title: 'changed' }), soon)
      s.sent.length = 0
      release.open()
      const result = { ok: true, result: { options: offered('small') } }
      expect(await s.result(commandId)).toEqual(result)
      expect(s.sent).toEqual([{ type: 'command_result', commandId, ...result }, latest])
    },
  )

  it('does not repeat unchanged options after sending a result, even a duplicate', async () => {
    const s = await online()
    const commandId = s.setOption('small')
    await s.result(commandId)
    expect(s.sent.at(-1)?.type).toBe('command_result')
    s.sent.length = 0
    s.send(
      'set_option',
      {
        sessionId: 's1',
        agent: 'codex',
        cwd: '/work',
        nativeSessionId: 'native-1',
        options: {},
        option: 'model',
        value: 'small',
      },
      commandId,
    )
    expect(s.sent).toMatchObject([{ type: 'command_result', commandId }])
  })

  it('do not hold up those of another session, nor those of none', async () => {
    const ready = gate()
    const { begun, store } = slowBegin(ready.opened)
    const s = await online({ store })
    const held = s.prompt()
    const waiting = s.cancel()
    await s.result(s.prompt('o1', 's2'))
    await s.result(s.listOptions())
    await s.result(s.send('check_dir', { path: '/work' }))
    expect([s.said(held), s.said(waiting)]).toEqual([[], []])
    expect(begun).not.toContain(waiting)
    ready.open()
    expect(await s.result(waiting)).toEqual(OK)
  })

  it('are not held up by a list of options that never comes', async () => {
    const s = await online()
    s.agent.listOptions = never
    const listing = s.listOptions()
    await s.result(s.prompt())
    await s.result(s.cancel())
    expect(s.said(listing)).toEqual([])
    await s.manager.stop()
    expect(await s.result(listing)).toEqual(refused('command_undelivered'))
  })

  it('that wait are overtaken by nothing, also not by news that the session is gone', async () => {
    const ready = gate()
    const s = await online(slowBegin(ready.opened))
    s.agent.opening = never()
    const prompted = s.prompt()
    s.handler.gone('s1')
    await idle()
    ready.open()
    expect(await s.result(prompted)).toEqual(refused('no_turn_in_progress'))
    await idle()
    expect(s.agent.session).toBeUndefined()
    expect(s.manager.runningTurns()).toEqual([])
  })
})

describe('the directory of a command', () => {
  /** 真的目录：`range/work` 能用，`range/link` 指到它，`outside` 在范围之外 */
  async function places() {
    const top = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-commands-')))
    dirs.push(top)
    const work = join(top, `range/work-${SECRET}`)
    const outside = join(top, `outside-${SECRET}`)
    await mkdir(work, { recursive: true })
    await mkdir(outside)
    await symlink(work, join(top, 'range/link'))
    const s = await online({ checkDir: (path) => checkDir(path, [join(top, 'range')]) })
    return { s, work, outside, link: join(top, 'range/link') }
  }

  it.each([
    ['prompt', (s: Awaited<ReturnType<typeof online>>, cwd: string) => s.prompt('t1', 's1', cwd)],
    ['set_option', (s: Awaited<ReturnType<typeof online>>, cwd: string) => s.setOption('x', cwd)],
    ['list_options', (s: Awaited<ReturnType<typeof online>>, cwd: string) => s.listOptions(cwd)],
  ])('is checked before the agent gets it: %s', async (_, send) => {
    const { s, work, outside, link } = await places()
    expect(await s.result(send(s, outside))).toEqual(refused('dir_not_allowed'))
    expect(await s.result(send(s, join(outside, 'nothing')))).toEqual(refused('dir_not_allowed'))
    expect(await s.result(send(s, `${work}/nothing`))).toEqual(refused('dir_not_found'))
    expect(s.agent.did).toEqual([])
    await s.result(send(s, link))
    expect(s.agent.did[0]).toMatch(new RegExp(`^(open|list) ${work}$`))
    // 答复里也不带路径
    const errors = s.sent.flatMap((m) => (m.type === 'command_result' && m.error ? [m.error] : []))
    expect(errors).toHaveLength(3)
    expect(JSON.stringify(errors)).not.toContain(SECRET)
  })

  it('is checked again while the agent is open', async () => {
    const { s, work, outside } = await places()
    await s.result(s.prompt('t1', 's1', work))
    s.end()
    await vi.waitFor(() => expect(s.manager.runningTurns()).toEqual([]), soon)
    expect(await s.result(s.prompt('t2', 's1', outside))).toEqual(refused('dir_not_allowed'))
    await rm(work, { recursive: true })
    expect(await s.result(s.prompt('t3', 's1', work))).toEqual(refused('dir_not_found'))
    expect(s.agent.did).toEqual([`open ${work}`, `prompt ${TEXT}`])
  })
})

describe('directories that hang', () => {
  it('hold up nothing but their own commands', { timeout: 20_000 }, async () => {
    const top = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-commands-')))
    dirs.push(top)
    const dead = await makeDeadDir(top)
    const options = { command: commandWithDeadDirs(), limitMs: 5000 }
    const s = await online({ checkDir: (path) => checkDir(path, [top], options) })
    const sessions = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6']
    const prompted = sessions.map((sessionId) => s.prompt(`t-${sessionId}`, sessionId, dead))
    const checked = s.send('check_dir', { path: dead })
    await vi.waitFor(async () => expect(await stuckOn(dead)).toHaveLength(7), soon)

    const cancelled = sessions.map((sessionId) =>
      s.send('cancel', { sessionId, turnId: `t-${sessionId}` }),
    )
    for (const commandId of cancelled) expect(await s.result(commandId)).toEqual(OK)
    for (const commandId of prompted) {
      expect(await s.result(commandId)).toEqual(refused('no_turn_in_progress'))
    }
    expect(await s.result(s.prompt('t1', 's1', top))).toMatchObject(OK)
    s.end()
    await vi.waitFor(() => expect(s.spool.pending('s1')).toHaveLength(1), soon)
    // 上面这些都没有等到时限
    expect(s.said(checked)).toEqual([])
    await Promise.all([s.handler.stop(), s.manager.stop()])
    expect(s.said(checked)).toEqual([refused('dir_not_responding')])
    const stuck = await stuckOn(dead)
    await vi.waitFor(() => expect(stuck.filter(isAlive)).toEqual([]), soon)
  })
})

describe('the question of the center after a connection', () => {
  const params = {
    sessionId: 's1',
    agent: 'codex',
    cwd: '/work',
    nativeSessionId: 'native-1',
    options: {},
  } as const

  it('replays changes in execution order across two disconnects and a restart', async () => {
    const s = await online()
    // c1 断线时没收到。再次上线，先收到新的 c2，中心读到对账答复才补发 c1
    expect((await s.again('c1')).unseen).toEqual(['c1'])
    const first = s.send('set_option', { ...params, option: 'model', value: 'small' }, 'c2')
    const last = s.send('set_option', { ...params, option: 'mode', value: 'ask' }, 'c1')
    await s.result(first)
    await s.result(last)
    expect(s.agent.did).toEqual(['open /work', 'set small', 'set ask'])
    s.cut()
    await s.handler.stop()
    const next = await start({ dir: s.dir })
    next.connect(last, first)
    expect(next.sent).toMatchObject([
      {
        type: 'commands_state',
        seen: [
          { commandId: first, result: { options: offered('small') } },
          { commandId: last, result: { options: { ...offered('small'), mode: choice('ask') } } },
        ],
      },
    ])
    const later = next.send('set_option', { ...params, option: 'model', value: 'big' }, 'c3')
    await next.result(later)
    const { seen } = await next.again(later, last, first)
    expect(seen.map((item) => item.commandId)).toEqual([first, last, later])
  })

  it.each(['c2', 'c1'])('keeps the change order if saving %s has to be retried', async (failed) => {
    let full = true
    const s = await online({
      store: (real) => ({
        finish(id, result) {
          if (id === failed && full) throw storageError()
          return real.finish(id, result)
        },
      }),
    })
    const first = s.send('set_option', { ...params, option: 'model', value: 'small' }, 'c2')
    const last = s.send('set_option', { ...params, option: 'mode', value: 'ask' }, 'c1')
    await s.result(first)
    await s.result(last)
    expect(s.store.get(failed)?.state).toBe('running')
    const listing = s.send('list_options', { agent: 'codex', cwd: '/work' }, 'c3')
    await s.result(listing)
    const order = async (sender: typeof s) =>
      (await sender.again(last, listing, first)).seen.map((item) => item.commandId)
    expect(await order(s)).toEqual([first, listing, last])
    full = false
    s.clock.advance(RETRY_MS)
    await vi.waitFor(() => expect(s.store.get(failed)?.state).toBe('done'), soon)
    await s.handler.stop()
    expect(await order(await start({ dir: s.dir }))).toEqual([first, listing, last])
  })

  it.each(['disk', 'memory'])(
    'reports earlier option changes from %s before a newer change in the first 1000 asked about',
    async (where) => {
      const s = await online({
        store: (real) => ({
          async finish(id, result) {
            if (where === 'memory' && id === 'c1001') throw storageError()
            await real.finish(id, result)
          },
        }),
      })
      const first = s.send('set_option', { ...params, option: 'mode', value: 'ask' }, 'c1001')
      const last = s.send('set_option', { ...params, option: 'mode', value: 'safe' }, 'c1')
      await s.result(first)
      await s.result(last)
      const later = s.send('set_option', { ...params, option: 'mode', value: 'new' }, 'c1002')
      await s.result(later)
      s.cut()
      const next = where === 'disk' ? await start({ dir: s.dir }) : s
      const asked = Array.from({ length: 1000 }, (_, i) => 'c' + String(i + 1))
      const state = await next.again(...asked)
      expect(state.unseen).toEqual(asked.slice(1))
      const changes = next.sent.flatMap((m) =>
        m.type === 'commands_state' ? m.seen : m.type === 'command_result' ? [m] : [],
      )
      expect(changes.map((c) => c.commandId)).toEqual([first, last, later])
      expect(changes.at(-1)).toMatchObject({ type: 'command_result', commandId: later })
    },
  )

  it('reports an unasked option result in memory before a later one on disk', async () => {
    const s = await online({
      store: (real) => ({
        async finish(id, result) {
          if (id === first) throw storageError()
          await real.finish(id, result)
        },
      }),
    })
    const first = s.setOption('first')
    const second = s.setOption('second')
    await s.result(first)
    await s.result(second)
    await s.again()
    const results = s.sent.flatMap((m) => (m.type === 'command_result' ? [m.commandId] : []))
    expect(results).toEqual([first, second])
  })

  it('is answered truly for every command, those with a result that was not asked for follow', async () => {
    const dir = await tempDir()
    const before = await openCommandStore(dir)
    await before.finish('old', OK)
    await before.finish('asked', OK)
    // 前一个程序没有做完，启动时也没有补上
    await before.begin('left')
    await writeFile(join(dir, 'bad.json'), 'x')
    const s = await busy({ dir })
    const listing = (s.agent.listOptions = vi.fn(never))
    const running = s.listOptions()
    await vi.waitFor(() => expect(listing).toHaveBeenCalled(), soon)

    const state = await s.again('asked', 'left', 'bad', running, 'new', '../x')
    expect(state).toEqual({
      seen: [
        { commandId: 'asked', ...OK },
        { commandId: 'left', ...refused('command_result_unknown') },
        { commandId: 'bad', ...refused('command_result_unknown') },
      ],
      running: [running],
      unseen: ['new', '../x'],
    })
    await vi.waitFor(() => expect(s.sent.at(-1)!.type).toBe('session_info'), soon)
    const [first, ...others] = s.sent.map((m) =>
      m.type === 'command_result' ? m.commandId : m.type,
    )
    expect(first).toBe('commands_state')
    expect(others.pop()).toBe('session_info')
    expect(others.sort()).toEqual(['c1', 'old'])

    // 坏掉的也不再执行
    s.send('cancel', { sessionId: 's1', turnId: 't1' }, 'bad')
    expect(s.said('bad')).toEqual([
      refused('command_result_unknown'),
      refused('command_result_unknown'),
    ])
    expect(s.manager.runningTurns()).toHaveLength(1)
    for (const { commandId } of s.store.unacked()) s.handler.acked(commandId)
    await vi.waitFor(() => expect(s.store.unacked()).toEqual([]), soon)
    s.sent.length = 0
    await s.again()
    await idle()
    expect(s.sent.map((m) => m.type)).toEqual(['commands_state', 'session_info'])
  })

  it('is answered with running while a command is being noted, or its result', async () => {
    const noted = gate()
    const stored = gate()
    const s = await online({
      store: (real) => ({
        ...slowBegin(noted.opened).store(real),
        ...slowFinish(stored.opened).store(real),
      }),
    })
    const commandId = s.cancel()
    await idle()
    expect(s.store.get(commandId)).toBeUndefined()
    expect(await s.again(commandId)).toEqual({ seen: [], running: [commandId], unseen: [] })
    noted.open()
    await vi.waitFor(() => expect(s.store.get(commandId)).toBeDefined(), soon)
    await idle()
    expect(await s.again(commandId)).toEqual({ seen: [], running: [commandId], unseen: [] })
    expect(s.said(commandId)).toEqual([])
    stored.open()
    expect(await s.result(commandId)).toEqual(refused('no_turn_in_progress'))
  })

  it('is answered with unseen for what had not begun, which is then never carried out', async () => {
    const ready = gate()
    const { begun, store } = slowBegin(ready.opened)
    const s = await online({ store })
    const prompted = s.prompt()
    const cancelled = s.cancel()
    await idle()
    expect(await s.again(prompted, cancelled)).toEqual({
      ...{ seen: [], running: [prompted], unseen: [cancelled] },
    })
    ready.open()
    expect(await s.result(prompted)).toMatchObject(OK)
    await idle()
    expect(begun).toEqual([prompted])
    expect(s.manager.runningTurns()).toHaveLength(1)
    // 中心再发一次就照做
    s.send('cancel', { sessionId: 's1', turnId: 't1' }, cancelled)
    expect(await s.result(cancelled)).toEqual(OK)
    expect(begun).toEqual([prompted, cancelled])
  })

  it('does not bring back the old ones when the center sends them again', async () => {
    const ready = gate()
    const { begun, store } = slowBegin(ready.opened)
    const s = await online({ store })
    const held = s.setOption('zero')
    const [first, second] = [s.setOption('first'), s.setOption('second')]
    await idle()
    expect((await s.again(held, first, second)).unseen).toEqual([first, second])
    // 旧的那两步还排在队里
    for (const [commandId, value] of [
      [first, 'first'],
      [second, 'second'],
    ] as const) {
      const rest = { agent: 'codex', nativeSessionId: 'native-1', options: {} } as const
      const change = { sessionId: 's1', cwd: '/work', option: 'model', value } as const
      s.send('set_option', { ...rest, ...change }, commandId)
    }
    ready.open()
    expect(await s.result(second)).toMatchObject(OK)
    await idle()
    expect(begun).toEqual([held, first, second])
    expect(s.agent.did).toEqual(['open /work', 'set zero', 'set first', 'set second'])
  })

  it('is answered with running for what waits on this connection, as it will be carried out', async () => {
    const ready = gate()
    const s = await start(slowBegin(ready.opened))
    const prompted = s.prompt()
    const cancelled = s.cancel()
    s.connect(prompted, cancelled)
    expect(s.sent).toMatchObject([{ running: [prompted, cancelled], unseen: [] }])
    ready.open()
    expect(await s.result(cancelled)).toEqual(OK)
  })

  it('is answered first, no result goes out before it', async () => {
    const ready = gate()
    const s = await busy({
      checkDir: async (path) => {
        if (path === '/slow') await ready.opened
        return { resolvedPath: path }
      },
    })
    const checked = s.send('check_dir', { path: '/slow' })
    const other = s.listOptions('/slow')
    await vi.waitFor(() => expect(s.store.get(other)).toBeDefined(), soon)
    s.cut()
    s.sent.length = 0
    s.dial()
    ready.open()
    await vi.waitFor(() => {
      expect(s.store.get(checked)?.state).toBe('done')
      expect(s.store.get(other)?.state).toBe('done')
    }, soon)
    await idle()
    expect(s.sent).toEqual([])
    s.handler.pending([checked])
    expect(s.sent[0]).toMatchObject({ seen: [{ commandId: checked, ok: true }], running: [] })
    expect(await s.result(other)).toMatchObject(OK)
  })

  it('waits for the next question after sending the answer disconnects the line', async () => {
    const s = await start()
    const id = s.send('check_dir', { path: '/work' })
    await vi.waitFor(() => expect(s.store.get(id)?.state).toBe('done'), soon)
    vi.spyOn(s.uplink, 'send').mockImplementationOnce(() => s.cut())
    s.connect(id)
    s.dial()
    s.send('check_dir', { path: '/work' }, id)
    expect(s.sent).toEqual([])
    s.handler.pending([id])
    expect(s.sent).toMatchObject([{ type: 'commands_state', seen: [{ commandId: id }] }])
  })

  it('is answered in several messages when one cannot hold it', async () => {
    const dir = await tempDir()
    const before = await openCommandStore(dir)
    const long: StoredResult = {
      ok: false,
      error: { code: 'internal', message: 'x'.repeat(1.5 * 1024 * 1024) },
    }
    for (const commandId of ['l1', 'l2', 'l3']) await before.finish(commandId, long)
    // 后创建的先执行了；即使两条结果分在不同的答复里，也要按执行次序排好再补报
    for (const id of ['c2', 'c1']) {
      before.noteOptionChange(id)
      await before.finish(id, { ok: true, result: { options: offered(id) } })
    }
    const ready = gate()
    const s = await online({ dir, ...slowBegin(ready.opened) })
    const running = s.send('cancel', { sessionId: 's1', turnId: 't1' }, 'busy')
    await idle()
    s.uplink.info.emit('s1', { options: offered('latest') })
    await s.again('c1', 'l1', 'n1', 'l2', running, 'l3', 'c2')
    await vi.waitFor(() => expect(s.sent).toHaveLength(3), soon)
    expect(s.sent).toMatchObject([
      {
        seen: [{ commandId: 'c2' }, { commandId: 'l1' }, { commandId: 'l2' }],
        running: [running],
        unseen: [],
      },
      { seen: [{ commandId: 'l3' }, { commandId: 'c1' }], running: [], unseen: ['n1'] },
      { type: 'session_info', sessionId: 's1', options: offered('latest') },
    ])
    ready.open()
    await s.result(running)
  })

  it('brings the results of what went on while there was no connection', async () => {
    const ready = gate()
    const s = await online({
      checkDir: (path) => ready.opened.then(() => ({ resolvedPath: path })),
    })
    const prompted = s.prompt()
    await vi.waitFor(() => expect(s.store.get(prompted)).toBeDefined(), soon)
    s.cut()
    ready.open()
    await vi.waitFor(() => expect(s.store.get(prompted)?.state).toBe('done'), soon)
    s.end()
    await vi.waitFor(() => expect(s.spool.pending('s1')).toHaveLength(1), soon)
    expect(s.said(prompted)).toEqual([])
    const result = { ok: true, result: { nativeSessionId: 'native-1' } }
    expect((await s.again(prompted)).seen).toEqual([{ commandId: prompted, ...result }])
    expect(s.sent.map((m) => m.type)).toEqual(['records', 'commands_state', 'session_info'])
  })
})

describe('a full disk', () => {
  it('does not keep the user from stopping things, everything else is refused', async () => {
    const s = await busy()
    const approvalId = await s.approval()
    const restore = await breakDir(s.dir)
    const did = [...s.agent.did]
    const no = refused('storage_error')
    const failed = [
      ...[s.send('check_dir', { path: '/work' }), s.listOptions(), s.setOption()],
      s.prompt('o1', 's2'),
    ]
    for (const commandId of failed) expect(await s.result(commandId)).toEqual(no)
    expect(s.agent.did).toEqual(did)

    const answer = { sessionId: 's1', approvalId, optionId: 'yes' }
    const done = [s.send('answer_approval', answer), s.cancel(), s.close()]
    for (const commandId of done) expect(await s.result(commandId)).toEqual(OK)
    expect(s.manager.runningTurns()).toEqual([])

    // 内存里的和本机写着的一样算数
    const all = [...failed, ...done]
    const { seen, unseen } = await s.again(...all.slice(1))
    expect(seen.map((one) => one.commandId)).toEqual(all.slice(1))
    expect(unseen).toEqual([])
    await s.result(all[0]!)
    s.send('cancel', { sessionId: 's1', turnId: 't1' }, done[1])
    expect(s.said(done[1]!)).toEqual([OK, OK])

    const logged = s.lines.length
    s.clock.advance(3 * RETRY_MS)
    await idle()
    expect(s.lines).toHaveLength(logged)
    await restore()
    s.sent.length = 0
    s.clock.advance(RETRY_MS)
    await vi.waitFor(() => all.forEach((id) => expect(s.store.get(id)).toBeDefined()), soon)
    const stored = (await openCommandStore(s.dir)).unacked().map((one) => one.commandId)
    expect(stored).toEqual(expect.arrayContaining(all))
    // 写成了不用再说一遍
    await idle()
    expect(s.sent).toEqual([])
    expect(s.clock.armed(RETRY_MS)).toBe(0)
    expect(await s.result(s.listOptions())).toMatchObject(OK)
  })

  it('does not hold up the next command, whatever becomes of the one that is refused', async () => {
    let calls = 0
    const s = await busy({
      store: (real) => ({
        // 第二条记不下，它的结果也一直写不完
        begin: (...args) => (++calls === 2 ? Promise.reject(storageError()) : real.begin(...args)),
        finish: (...args) => (calls === 2 ? never() : real.finish(...args)),
      }),
    })
    const changed = s.setOption()
    await vi.waitFor(() => expect(calls).toBe(2), soon)
    await idle()
    const cancelled = s.cancel()
    expect(await s.result(cancelled)).toEqual(OK)
    expect(s.said(changed)).toEqual([])
  })

  it('is tried again until the result is stored', async () => {
    const s = await online()
    const commandId = s.listOptions()
    s.agent.listOptions = () => {
      s.disk.full = true
      return Promise.resolve(offered('x'))
    }
    await s.result(commandId)
    expect(s.store.get(commandId)).toEqual({ state: 'running' })
    for (let i = 0; i < 3; i++) {
      await s.clock.untilArmed(RETRY_MS)
      s.clock.advance(RETRY_MS)
    }
    await s.clock.untilArmed(RETRY_MS)
    s.disk.full = false
    s.clock.advance(RETRY_MS)
    await vi.waitFor(() => expect(s.store.get(commandId)?.state).toBe('done'), soon)
    expect(s.lines.filter(({ message }) => message.includes('not stored'))).toHaveLength(1)
  })

  it('does not matter any more once the center has the result', async () => {
    const s = await online()
    s.disk.full = true
    const commandId = s.cancel()
    await s.result(commandId)
    expect(s.clock.armed(RETRY_MS)).toBe(1)
    s.handler.acked(commandId)
    expect(s.clock.armed(RETRY_MS)).toBe(0)
    expect(await s.again(commandId)).toEqual({ seen: [], running: [], unseen: [commandId] })
  })

  it.each([true, false])(
    'may be written to while the center confirms the result, and it works: %s',
    async (works) => {
      const s = await online()
      s.disk.full = true
      const commandId = s.cancel()
      await s.result(commandId)
      s.disk.full = false
      // 真的在写，写到一半
      const writing = gate()
      const written = gate()
      vi.spyOn(await fileHandlePrototype(), 'datasync').mockImplementationOnce(async () => {
        writing.open()
        await written.opened
        if (!works) throw ioError('ENOSPC')
      })
      s.clock.advance(RETRY_MS)
      await writing.opened
      s.handler.acked(commandId)
      written.open()
      await idle()
      expect(s.clock.armed(RETRY_MS)).toBe(0)
      await s.handler.stop()
      expect((await openCommandStore(s.dir)).unacked()).toEqual([])
    },
  )

  it('keeps what the center has confirmed, it is said and confirmed once more', async () => {
    const s = await online()
    const commandId = s.listOptions()
    await s.result(commandId)
    s.disk.full = true
    s.handler.acked(commandId)
    await vi.waitFor(() => expect(JSON.stringify(s.lines)).toContain('storage_error'), soon)
    s.disk.full = false
    await s.again()
    await s.result(commandId)
    s.handler.acked(commandId)
    await vi.waitFor(() => expect(s.store.unacked()).toEqual([]), soon)
  })
})

describe('a deleted session', () => {
  /** 有一个回合，和中心还没确认的记录 */
  async function deleted(opts?: Options) {
    const s = await busy(opts)
    await s.approval()
    s.handler.watch('s1', true)
    await vi.waitFor(() => expect(s.sent.at(-1)).toMatchObject({ type: 'records' }), soon)
    s.sent.length = 0
    return s
  }

  it.each([
    ['close_session', (s: Awaited<ReturnType<typeof deleted>>) => void s.close()],
    ['session_gone', (s: Awaited<ReturnType<typeof deleted>>) => s.handler.gone('s1')],
  ])('leaves nothing behind: %s', async (_, end) => {
    const s = await deleted()
    end(s)
    await vi.waitFor(() => expect(s.spool.pending('s1')).toEqual([]), soon)
    expect(s.manager.runningTurns()).toEqual([])
    expect(s.manager.isOpen('s1')).toBe(false)
    expect(s.marks.all()).toEqual([])
    await idle()
    expect(s.sent.filter((m) => 'sessionId' in m)).toEqual([])
    // 不再算在看的里面
    s.handler.rewatch('s1')
    s.cut()
    expect(s.watching).toEqual(['s1 on'])
  })

  it('sends nothing more, also not what is just being written', async () => {
    const s = await deleted()
    const written = gate()
    const { append } = s.spool
    const appending = vi.spyOn(s.spool, 'append').mockImplementationOnce(async (...args) => {
      await written.opened
      return append(...args)
    })
    s.end()
    await vi.waitFor(() => expect(appending).toHaveBeenCalled(), soon)
    s.handler.gone('s1')
    await idle()
    written.open()
    await vi.waitFor(() => expect(s.spool.pending('s1')).toEqual([]), soon)
    await idle()
    expect(s.sent.filter((m) => 'sessionId' in m)).toEqual([])
  })

  it('is reported when it cannot be cleared, the center will ask again', async () => {
    const s = await deleted()
    const drop = vi.spyOn(s.uplink, 'drop').mockRejectedValueOnce(storageError())
    expect(await s.result(s.close())).toEqual(refused('storage_error'))
    expect(await s.result(s.close())).toEqual(OK)
    expect(drop).toHaveBeenCalledTimes(2)
    expect(s.spool.pending('s1')).toEqual([])
  })

  it('is cleared again every 5 seconds after the center has only said that it is gone', async () => {
    const s = await deleted()
    const drop = vi.spyOn(s.uplink, 'drop').mockRejectedValue(storageError())
    s.handler.gone('s1')
    for (let i = 1; i < 4; i++) {
      await vi.waitFor(() => expect(drop).toHaveBeenCalledTimes(i), soon)
      // 每批记录都会得到这个答复，不会因此多试
      s.handler.gone('s1')
      await s.clock.untilArmed(RETRY_MS)
      expect(s.clock.armed(RETRY_MS)).toBe(1)
      s.clock.advance(RETRY_MS)
    }
    await s.clock.untilArmed(RETRY_MS)
    drop.mockRestore()
    s.cut() // 和连接无关
    s.clock.advance(RETRY_MS)
    await vi.waitFor(() => expect(s.spool.pending('s1')).toEqual([]), soon)
    await idle()
    expect(s.clock.armed(RETRY_MS)).toBe(0)
    expect(s.lines.filter(({ message }) => message.includes('not cleared'))).toHaveLength(1)
  })

  it('is not tried again when its id is no id', async () => {
    const s = await online()
    s.handler.gone('../x')
    await vi.waitFor(() => expect(JSON.stringify(s.lines)).toContain('invalid_request'), soon)
    await idle()
    expect(s.clock.pending()).toBe(0)
  })
})

describe('sessions that the center watches', () => {
  it('are switched off with the connection, and then forgotten', async () => {
    const s = await busy()
    s.handler.watch('s1', true)
    s.handler.watch('s2', true)
    s.handler.watch('s3', true)
    s.handler.watch('s3', false)
    s.watching.length = 0
    s.cut()
    expect(s.watching.sort()).toEqual(['s1 off', 's2 off'])
    s.cut()
    expect(s.watching).toHaveLength(2)
  })

  it('are the only ones whose content is repeated', async () => {
    const s = await busy()
    s.handler.rewatch('s1')
    s.handler.watch('s1', true)
    s.handler.rewatch('s1')
    s.handler.watch('s1', false)
    s.handler.rewatch('s1')
    s.handler.watch('s1', true)
    s.cut()
    s.handler.rewatch('s1')
    expect(s.watching).toEqual(['s1 on', 's1 on', 's1 off', 's1 on', 's1 off'])
  })
})

describe('stopping', () => {
  it('lets what has begun end, and begins nothing else', async () => {
    const noted = gate()
    const stored = gate()
    const { begun, store } = slowBegin(noted.opened)
    const s = await online({
      store: (real) => ({ ...store(real), ...slowFinish(stored.opened).store(real) }),
    })
    const prompted = s.prompt()
    const cancelled = s.cancel()
    await idle()
    let stopped = false
    const stopping = s.handler.stop().then(() => (stopped = true))
    noted.open()
    await idle()
    expect(stopped).toBe(false)
    stored.open()
    await stopping
    expect(s.said(prompted)).toMatchObject([OK])
    expect(begun).toEqual([prompted])
    expect(s.store.get(cancelled)).toBeUndefined()
    await s.handler.stop()
  })

  it('waits for a command that the session manager has to break off', async () => {
    const s = await online()
    s.agent.listOptions = never
    const listing = s.listOptions()
    await vi.waitFor(() => expect(s.agent.did).toHaveLength(1), soon)
    const stopping = s.handler.stop()
    await s.manager.stop()
    await stopping
    expect(s.said(listing)).toEqual([refused('command_undelivered')])
    expect(s.store.get(listing)).toMatchObject({ state: 'done' })
  })

  it('ignores all that comes later', async () => {
    const s = await busy()
    const [prompted] = s.store.unacked()
    await s.handler.stop()
    s.sent.length = 0
    s.watching.length = 0
    const { turnId } = s.manager.runningTurns()[0]!
    const commandId = s.cancel(turnId)
    s.handler.gone('s1')
    s.handler.watch('s1', true)
    s.handler.pending([commandId])
    s.handler.acked(prompted!.commandId)
    await idle()
    expect(s.store.unacked()).toEqual([prompted])
    expect(s.manager.runningTurns()).toHaveLength(1)
    expect(s.store.get(commandId)).toBeUndefined()
    expect([s.sent, s.watching]).toEqual([[], []])
    s.cut()
  })

  it.each([true, false])(
    'tries once more to store what could not be stored, and it works: %s',
    async (works) => {
      const s = await online()
      s.disk.full = true
      const commandId = s.cancel()
      await s.result(commandId)
      vi.spyOn(s.uplink, 'drop').mockRejectedValue(storageError())
      s.handler.gone('s2')
      await vi.waitFor(() => expect(s.clock.armed(RETRY_MS)).toBe(2), soon)
      s.disk.full = !works
      await s.handler.stop()
      expect(s.store.get(commandId)?.state).toBe(works ? 'done' : undefined)
      expect(s.clock.armed(RETRY_MS)).toBe(0)
    },
  )
})

it('新模式续用会话也保存原派活指令号和启用记录', async () => {
  const s = await online()
  const id = s.send('prompt', {
    sessionId: 's1',
    turnId: 't1',
    cwd: '/work',
    text: TEXT,
    agent: 'codex',
    nativeSessionId: 'native-1',
    options: {},
    lastSeq: 3,
    trackTools: true,
  })
  expect(await s.result(id)).toMatchObject({ ok: true })
  expect(s.marks.all()[0]?.tracking).toMatchObject({ commandId: id, delivery: 'delivered' })
  expect(s.spool.pending('s1')[0]).toMatchObject({
    seq: 4,
    kind: 'tool_tracking',
    body: { mode: 'enabled' },
  })
  const approvalId = await s.approval()
  const answer = s.send('answer_approval', { sessionId: 's1', approvalId, optionId: 'yes' })
  expect(await s.result(answer)).toEqual(OK)
  await vi.waitFor(
    () =>
      expect(s.spool.pending('s1')).toContainEqual(
        expect.objectContaining({ kind: 'approval_resolved', eventId: answer }),
      ),
    soon,
  )
  s.end()
})

it.each([
  ['thread_1', 'thread_1'],
  ['/work/thread', undefined],
  ['x'.repeat(129), undefined],
])(
  '只在尝试派活后结果未知时通过内部回执保留可核实的原生编号 %s',
  async (nativeSessionId, binding) => {
    const s = await online()
    const open = s.agent.driver.open
    const prompt = vi.fn(() => {
      throw new EdgeError('adapter_exited', 'lost')
    })
    s.agent.driver.open = async (input) =>
      Object.assign(await open(input), { nativeSessionId, prompt })
    const commandId = s.send('prompt', {
      sessionId: 's1',
      turnId: 't1',
      text: TEXT,
      agent: 'codex',
      cwd: '/work',
      nativeSessionId: null,
      options: {},
      lastSeq: 0,
      trackTools: true,
    })
    const expected = {
      ...refused('command_result_unknown'),
      ...(binding && { promptBinding: binding }),
    }
    await s.result(commandId)
    expect(s.sent.filter((m) => m.type === 'command_result')).toEqual([
      { type: 'command_result', commandId, ...expected },
    ])
    expect(s.store.get(commandId)).toMatchObject({ state: 'done', result: expected })
    expect((await s.again(commandId)).seen).toEqual([{ commandId, ...expected }])
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(s.lines)).not.toContain(nativeSessionId)
  },
)
