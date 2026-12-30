import { chmod, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAcpDriver } from '../../src/driver/acp/acp-driver.js'
import { startAdapter, type AdapterProcess } from '../../src/driver/acp/adapter-process.js'
import { ADAPTER_ENV, endLeftovers, existingPids } from '../../src/driver/acp/leftovers.js'
import type { DriverSession } from '../../src/driver/types.js'
import { EdgeError } from '../../src/errors.js'
import type { Step } from '../fake-agent/scenario.js'
import type { Fields, Logger } from '../../src/log.js'
import {
  alive,
  cleanup,
  commandPids,
  driverOf,
  fake,
  groupMembers,
  open,
  openOn,
  profileOf,
  reader,
  slow,
  type Fake,
} from './helpers.js'

// 照样是真的，只是可以让它出一次错
vi.mock('../../src/driver/acp/leftovers.js', { spy: true })

const adapters: AdapterProcess[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(adapters.splice(0).map((adapter) => adapter.killGroup()))
  await cleanup()
})

const orphan: Step = { do: 'spawn_orphan', pidFile: 'orphan' }
const run: Step = { do: 'tool', id: 't1', kind: 'execute', titles: ['ls'] }
const ask: Step = { do: 'permission', toolId: 't1', title: 'ls' }
const cancelled = { outcome: { outcome: 'cancelled' } }

const adapterPid = async (f: Fake) => (await f.log())[0]!.pid
const orphanPid = async (f: Fake) => Number(await readFile(join(f.dir, 'orphan'), 'utf8'))

async function answers(f: Fake, count: number) {
  return vi.waitFor(async () => {
    const found = (await f.log()).filter(
      (e) => e.method === 'session/request_permission' && e.kind === 'response',
    )
    expect(found).toHaveLength(count)
    return found.map((e) => e.result ?? e.error)
  }, slow)
}

describe('an adapter that exits during a turn', { timeout: 30_000 }, () => {
  it('has left nothing in its group when error arrives', async () => {
    const { f, session, until, ended } = await open({
      turns: [
        [
          orphan,
          run,
          { ...ask, noWait: true },
          { do: 'gate', file: 'go' },
          { do: 'exit', code: 3 },
        ],
      ],
    })
    session.prompt('go')
    // 审批要在退出之前就到手：退出时还堵在路上的审批不给人看
    const events = await until('approval_requested')
    await writeFile(join(f.dir, 'go'), '')
    events.push(...(await until('error')))
    const group = await adapterPid(f)
    // 收到 error 的这一刻就看，不等
    expect(groupMembers(group)).toEqual([])
    expect(await alive(await orphanPid(f))).toBe(false)
    expect(events.map((e) => e.type).slice(-3)).toEqual(['approval_withdrawn', 'activity', 'error'])
    expect(await ended()).toBe(true)
  })

  it('is not held up by a process of another group that keeps the output open', async () => {
    const outsider: Step = { do: 'spawn_orphan', pidFile: 'orphan', ownGroup: true }
    const parts = Array.from({ length: 3000 }, (_, i) => `${i};`)
    const { f, session, until, ended } = await open({
      turns: [[outsider, { do: 'message', id: 'm1', parts }, { do: 'exit', code: 3 }]],
    })
    session.prompt('go')
    const events = await until('error')
    // 退出前写出来的都读到了
    expect(events.map((e) => (e.type === 'message_delta' ? e.text : '')).join('')).toBe(
      parts.join(''),
    )
    expect(events.at(-1)).toMatchObject({ code: 'adapter_exited' })
    expect(await ended()).toBe(true)
    // 别的组的进程不归我们管
    expect(await alive(await orphanPid(f))).toBe(true)
  })

  // 组里占着输出管道、不理 SIGTERM 的子进程：适配器退出到连接断开之间有好几秒
  const holder: Step = { ...orphan, holdOutput: true, speakOn: 'speak' }
  const turns: Step[][] = [
    [holder, run, { ...ask, noWait: true }, { do: 'gate', file: 'go' }, { do: 'exit', code: 3 }],
  ]

  it('takes no more input as soon as it exits, and still delivers what is in the pipe', async () => {
    const { f, session, approval, until, ended } = await open({ turns })
    session.prompt('go')
    const { approvalNativeId } = await approval()
    await writeFile(join(f.dir, 'go'), '')
    expect(await until('approval_withdrawn')).toEqual([
      { type: 'approval_withdrawn', approvalNativeId },
    ])
    expect(await alive(await orphanPid(f))).toBe(true)
    const gone = expect.objectContaining({ code: 'adapter_exited' })
    expect(() => session.answerApproval(approvalNativeId, 'yes')).toThrow(
      expect.objectContaining({ code: 'approval_not_pending' }),
    )
    expect(() => session.prompt('more')).toThrow(gone)
    await expect(session.setOption('mode', 'read-only')).rejects.toMatchObject({
      code: 'adapter_exited',
    })
    // 管道里还有话：文字照样给，审批不给人看
    await writeFile(join(f.dir, 'speak'), '')
    const rest = await until('error')
    expect(rest).toContainEqual({
      type: 'message_delta',
      messageId: 'late',
      text: 'from the pipe',
    })
    expect(rest.map((e) => e.type)).not.toContain('approval_requested')
    expect(groupMembers(await adapterPid(f))).toEqual([])
    expect(await ended()).toBe(true)
  })

  it('ends a change that is waiting for its answer', async () => {
    const { f, session, until } = await open({ turns, holdSetOption: 'read-only' })
    session.prompt('go')
    await until('approval_requested')
    const change = session.setOption('mode', 'read-only')
    const refused = expect(change).rejects.toMatchObject({ code: 'adapter_exited' })
    await writeFile(join(f.dir, 'go'), '')
    await refused
    expect(await alive(await orphanPid(f))).toBe(true)
  })

  it('still gives the withdrawal and the error when closed right after the exit', async () => {
    const { f, session, approval, until, ended } = await open({ turns })
    session.prompt('go')
    await approval()
    const pid = await adapterPid(f)
    await writeFile(join(f.dir, 'go'), '')
    // 进程号整个没了，说明退出已经被收到
    await vi.waitFor(() => expect(existsSync(`/proc/${pid}`)).toBe(false), slow)
    await session.close()
    expect((await until('error')).map((e) => e.type)).toEqual([
      'approval_withdrawn',
      'activity',
      'error',
    ])
    expect(await ended()).toBe(true)
    expect(groupMembers(pid)).toEqual([])
  })
})

describe('closing', { timeout: 30_000 }, () => {
  it('returns only when the whole group is gone, stubborn children included', async () => {
    const { f, session, until } = await open({ turns: [[orphan]] })
    session.prompt('go')
    await until('turn_end')
    const group = await adapterPid(f)
    expect(groupMembers(group)).toHaveLength(2)
    await Promise.all([session.close(), session.close()])
    expect(groupMembers(group)).toEqual([])
  })

  it('answers pending approvals as cancelled before the input closes', async () => {
    const { f, session, approval } = await open({ turns: [[run, ask]] })
    session.prompt('go')
    await approval()
    await session.close()
    expect(await answers(f, 1)).toEqual([cancelled])
  })

  it('answers one of two approvals and cancels the other', async () => {
    const both: Step = { ...ask, noWait: true }
    const { f, session, approval, until } = await open({
      turns: [[run, both, both, { do: 'wait' }]],
    })
    session.prompt('go')
    const first = await approval()
    const second = await approval()
    session.answerApproval(first.approvalNativeId, 'yes')
    session.cancel()
    expect((await until('turn_end'))[0]).toEqual({
      type: 'approval_withdrawn',
      approvalNativeId: second.approvalNativeId,
    })
    expect(await answers(f, 2)).toEqual([
      { outcome: { outcome: 'selected', optionId: 'yes' } },
      cancelled,
    ])
  })

  it('takes a request and its withdrawal that arrive together', async () => {
    const f = await fake({ turns: [[run, { ...ask, withdrawOn: 'now' }]] })
    await writeFile(join(f.dir, 'now'), '')
    const session: DriverSession = await driverOf(f).open({ cwd: f.dir })
    try {
      const events = session.events[Symbol.asyncIterator]()
      session.prompt('go')
      const seen: string[] = []
      while (seen.at(-1) !== 'turn_end') seen.push((await events.next()).value!.type)
      expect(seen).toEqual([
        'activity',
        'approval_requested',
        'approval_withdrawn',
        'activity',
        'turn_end',
      ])
    } finally {
      await session.close()
    }
  })
})

describe('an adapter that does not answer', { timeout: 30_000 }, () => {
  it.each(['open', 'reopen', 'listOptions'] as const)('is given up on: %s', async (call) => {
    const f = await fake({ startup: 'hang' })
    const driver = driverOf(f, { responseTimeoutMs: 3000 })
    const result =
      call === 'listOptions'
        ? driver.listOptions(f.dir)
        : driver.open({ cwd: f.dir, ...(call === 'reopen' && { nativeSessionId: 'x' }) })
    await expect(result).rejects.toMatchObject({
      code: 'adapter_exited',
      message: expect.stringContaining('stopped answering'),
    })
    expect(groupMembers(await adapterPid(f))).toEqual([])
  })

  it.each(['open', 'listOptions'] as const)(
    'is stopped when the caller gives up: %s',
    async (call) => {
      const f = await fake({ startup: 'hang' })
      const driver = driverOf(f)
      const caller = new AbortController()
      const { signal } = caller
      const start = () =>
        call === 'open' ? driver.open({ cwd: f.dir, signal }) : driver.listOptions(f.dir, signal)
      const reason = new EdgeError('no_turn_in_progress', 'not needed any more')
      const givenUp = expect(start()).rejects.toBe(reason)
      await vi.waitFor(async () => expect(await f.log()).toHaveLength(1), slow)
      caller.abort(reason)
      await givenUp
      expect(groupMembers(await adapterPid(f))).toEqual([])
      // 已经放弃了就不再起进程
      await expect(start()).rejects.toBe(reason)
      expect(await f.log()).toHaveLength(1)
    },
  )
})

describe('the adapter process', { timeout: 30_000 }, () => {
  it('always overrides a marker supplied in the settings', async () => {
    const f = await fake()
    const record = `require('node:fs').writeFileSync('marker', process.env.${ADAPTER_ENV})`
    const adapter = startAdapter({
      command: [process.execPath, '-e', record],
      cwd: f.dir,
      env: { [ADAPTER_ENV]: 'from-settings' },
    })
    adapters.push(adapter)
    expect(await adapter.exited).toBe('code 0')
    expect(adapter.marker).not.toBe('from-settings')
    expect(await readFile(join(f.dir, 'marker'), 'utf8')).toBe(adapter.marker)
  })

  // 写完再改名，测试不会读到写了一半的进程号
  const ready = 'echo $$ > ready.tmp\nmv ready.tmp ready'

  async function script(name: string, body: string) {
    const f = await fake()
    const path = join(f.dir, name)
    await writeFile(path, `#!/bin/sh\n${body}\n`)
    await chmod(path, 0o755)
    const adapter = startAdapter({ command: [path], cwd: f.dir, env: {} })
    adapters.push(adapter)
    await vi.waitFor(() => expect(existsSync(join(f.dir, 'ready'))).toBe(true), slow)
    const pid = Number(await readFile(join(f.dir, 'ready'), 'utf8'))
    expect(pid).toBeGreaterThan(1)
    return { f, adapter, pid }
  }
  const stubborn = `trap '' TERM\n${ready}\nwhile :; do sleep 1; done`

  // 进程名里有空格和括号时，/proc/<pid>/stat 不好读
  it.each(['plain', 'a) Z (b'])('is killed when SIGTERM is not enough: %s', async (name) => {
    const { adapter, pid } = await script(name, stubborn)
    const started = Date.now()
    await adapter.killGroup()
    expect(Date.now() - started).toBeGreaterThanOrEqual(3000)
    expect(groupMembers(pid)).toEqual([])
    await adapter.killGroup()
    expect(await adapter.exited).toBe('signal SIGKILL')
  })

  it('gets SIGTERM first', async () => {
    const body = `trap 'echo > told; exit 0' TERM\n${ready}\nwhile :; do sleep 0.1; done`
    const { f, adapter, pid } = await script('polite', body)
    await adapter.killGroup()
    expect(existsSync(join(f.dir, 'told'))).toBe(true)
    expect(groupMembers(pid)).toEqual([])
  })

  it('is stopped when closing its input is not enough', async () => {
    const body = `${ready}\nexec sleep 60`
    const { adapter, pid } = await script('deaf', body)
    const started = Date.now()
    expect(await adapter.stop()).toBe('signal SIGTERM')
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000)
    expect(groupMembers(pid)).toEqual([])
  })
})

describe('commands outside the group of the adapter', { timeout: 40_000 }, () => {
  const call = (id: string, more = {}): Step => ({
    ...{ do: 'tool', id, kind: 'execute', titles: ['make'] },
    ...more,
  })
  const command = (toolId: string, pidFile: string): Step => ({
    ...{ do: 'spawn_orphan', toolId, pidFile },
  })
  const said = (id: string): Step => ({ do: 'message', id, parts: ['on it'] })
  const go: Step = { do: 'gate', file: 'go' }
  const areAlive = (pids: number[]) => Promise.all(pids.map(alive))

  /** 第一个回合留下一个后台的服务，第二个回合有一条命令在跑，另外还有不归它管的 */
  async function twoTurns(ending: Step[], serviceId = 'old') {
    const service = [call(serviceId, { status: 'completed' }), command(serviceId, 'service')]
    // 之前的回合留下的，这个回合里也可能有它的更新
    const update = { sessionUpdate: 'tool_call_update', status: 'completed' }
    const second: Step[] = [
      { do: 'ignore_cancel' },
      call('old', { wire: update }),
      call('t1'),
      command('t1', 'command'),
      { do: 'spawn_orphan', pidFile: 'plain', ownGroup: true },
      said('m1'),
      go,
      ...ending,
    ]
    // 编号是模型服务给的，别的会话里可能有一样的
    const other = await open({ turns: [[call('t1'), command('t1', 'other'), said('m1'), go]] })
    other.session.prompt('go')
    await other.until('message_delta')
    const { f, session, until, ended } = await open({ turns: [service, second] })
    session.prompt('go')
    await until('turn_end')
    session.prompt('go on')
    await until('message_delta')
    const plain = Number(await readFile(join(f.dir, 'plain'), 'utf8'))
    const others = [
      ...(await commandPids(other.f, 'other')),
      ...(await commandPids(f, 'service')),
      plain,
    ]
    return { f, session, until, ended, mine: await commandPids(f, 'command'), others }
  }

  async function onlyMineAreGone(s: Awaited<ReturnType<typeof twoTurns>>) {
    expect(await areAlive(s.mine)).toEqual([false, false])
    expect(await areAlive(s.others)).toEqual(s.others.map(() => true))
    // 先结束的是 shell，它没有接着跑下一条
    expect(existsSync(join(s.f.dir, 'command.next'))).toBe(false)
  }

  it.each<[string, Step]>([
    ['the CLI is gone', { do: 'cli_gone', exitCode: null, signal: 'SIGKILL' }],
    ['the adapter exits', { do: 'exit', code: 3 }],
  ])('are gone when error arrives, those of the turn only: %s', async (_, ending) => {
    const s = await twoTurns([ending])
    await writeFile(join(s.f.dir, 'go'), '')
    await s.until('error')
    await onlyMineAreGone(s)
  })

  it('are gone when a session that does not react to the cancel is closed', async () => {
    const s = await twoTurns([])
    s.session.cancel()
    expect(await areAlive(s.mine)).toEqual([true, true])
    await s.session.close()
    await onlyMineAreGone(s)
  })

  it('spares the old service even if the new command has the same id', async () => {
    const s = await twoTurns([{ do: 'cli_gone', exitCode: null, signal: 'SIGKILL' }], 't1')
    await writeFile(join(s.f.dir, 'go'), '')
    await s.until('error')
    await onlyMineAreGone(s)
  })

  it('does not guess which command belongs to this turn when the earlier list is unavailable', async () => {
    vi.mocked(existingPids).mockImplementationOnce(() => {
      throw new Error('unavailable')
    })
    const s = await twoTurns([{ do: 'exit', code: 3 }], 't1')
    await writeFile(join(s.f.dir, 'go'), '')
    await s.until('error')
    expect(await areAlive(s.mine)).toEqual([true, true])
    expect(await areAlive(s.others)).toEqual(s.others.map(() => true))
  })

  it('are found by the id of an approval too', async () => {
    // 工具调用的开始还没有到
    const unseen = call('t2', { wire: { sessionUpdate: 'tool_call_update' } })
    const asks: Step = { do: 'permission', toolId: 't2', title: 'make' }
    const { f, session, approval, until } = await open({
      turns: [[unseen, asks, command('t2', 'command'), said('m1'), { do: 'exit', code: 3 }]],
    })
    session.prompt('go')
    session.answerApproval((await approval()).approvalNativeId, 'yes')
    await until('error')
    const pid = Number(await readFile(join(f.dir, 'command'), 'utf8'))
    expect(await alive(pid)).toBe(false)
  })

  it.each<[string, Step[]]>([
    ['the session is closed', []],
    ['the adapter exits', [{ do: 'after_turn', steps: [{ do: 'exit', code: 3 }] }]],
  ])('stay when no turn is running: %s', async (_, after) => {
    const { f, session, until } = await open({
      turns: [[call('t1'), command('t1', 'command'), ...after]],
    })
    session.prompt('go')
    await until('turn_end')
    const pids = await commandPids(f, 'command')
    if (after.length > 0) await until('error')
    else await session.close()
    expect(await areAlive(pids)).toEqual([true, true])
  })

  it('stay when the turn completes while the session is being closed', async () => {
    // 关闭时审批被回了取消，它接着就做完了，应答还来得及
    const { f, session, approval } = await open({
      turns: [
        [
          call('t1'),
          command('t1', 'command'),
          { do: 'ignore_cancel' },
          { do: 'permission', title: 'May I?' },
        ],
      ],
      linger: 500,
    })
    session.prompt('go')
    await approval()
    const pids = await commandPids(f, 'command')
    await session.close()
    expect(await areAlive(pids)).toEqual([true, true])
  })

  it('are gone when the CLI dies after a cancel that nobody reacts to', async () => {
    const gone: Step = { do: 'cli_gone', exitCode: null, signal: 'SIGKILL' }
    const s = await twoTurns([gone])
    s.session.cancel()
    await writeFile(join(s.f.dir, 'go'), '')
    await s.until('error')
    await onlyMineAreGone(s)
    // 只报一次
    expect(await s.ended()).toBe(true)
  })

  it('are gone when the CLI dies while the session is being closed', async () => {
    // 关闭时审批被回了取消，CLI 这时没了，1001 的应答还来得及
    const { f, session, approval, until, ended } = await open({
      turns: [
        [
          ...[call('t1'), command('t1', 'command')],
          { do: 'ignore_cancel' },
          { do: 'permission', title: 'May I?' },
          { do: 'cli_gone', exitCode: null, signal: 'SIGKILL' },
        ],
      ],
      linger: 500,
    })
    session.prompt('go')
    await approval()
    const pids = await commandPids(f, 'command')
    await session.close()
    expect(await areAlive(pids)).toEqual([false, false])
    // 是我们关的，不算出错
    expect(await until('activity')).toEqual([
      expect.objectContaining({ summary: expect.objectContaining({ status: 'unknown' }) }),
    ])
    expect(await ended()).toBe(true)
  })

  it('without an id are left alone', async () => {
    const f = await fake({
      turns: [[call(''), command('', 'command'), { do: 'exit', code: 3 }]],
    })
    const session = await openOn(f)
    session.prompt('go')
    await reader(session).until('error')
    expect(await areAlive(await commandPids(f, 'command'))).toEqual([true, true])
  })

  function recorder() {
    const logs: { message: string; fields: Fields | undefined }[] = []
    const write = (message: string, fields?: Fields) => void logs.push({ message, fields })
    const log: Logger = { info: write, warn: write, error: write }
    return { logs, log }
  }

  it.each(['the adapter exits', 'the session is closed'])(
    'do not hold the session up when they cannot be searched for: %s',
    async (how) => {
      vi.mocked(endLeftovers).mockRejectedValueOnce(new Error('a secret path'))
      const { logs, log } = recorder()
      const f = await fake({
        turns: [[call('t1'), said('m1'), go, { do: 'exit', code: 3 }]],
      })
      const session = await driverOf(f, { log }).open({ cwd: f.dir })
      const { until, ended } = reader(session)
      session.prompt('go')
      await until('message_delta')
      if (how === 'the adapter exits') {
        await writeFile(join(f.dir, 'go'), '')
        await until('error')
      }
      await session.close()
      if (how === 'the session is closed') {
        expect(await until('activity')).toMatchObject([{ summary: { status: 'unknown' } }])
      }
      expect(await ended()).toBe(true)
      expect(logs).toEqual([
        { message: 'cannot search for commands left running', fields: { agent: 'codex' } },
      ])
    },
  )

  it('do not hold the session up for ever, and are counted in the log', async () => {
    const { logs, log } = recorder()
    const f = await fake({
      turns: [[call('t1'), command('t1', 'command'), { do: 'exit', code: 3 }]],
    })
    const session = await driverOf(f, { log }).open({ cwd: f.dir })
    const { until, ended } = reader(session)
    // 发给单个进程的信号都不起作用
    const kill = process.kill.bind(process)
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) =>
      pid > 0 && signal !== 0 ? true : kill(pid, signal),
    )
    session.prompt('go')
    expect((await until('error')).at(-1)).toMatchObject({ message: 'adapter exited (code 3)' })
    expect(await ended()).toBe(true)
    expect(logs).toEqual([
      { message: 'commands left running', fields: { agent: 'codex', count: 2 } },
    ])
  })

  it('are not searched for by a driver of an agent that does not mark them', async () => {
    const f = await fake({
      turns: [[call('t1'), command('t1', 'command'), { do: 'exit', code: 3 }]],
    })
    const profile = profileOf(f)
    delete profile.toolCallEnv
    const session = await createAcpDriver(profile).open({ cwd: f.dir })
    session.prompt('go')
    await reader(session).until('error')
    expect(await areAlive(await commandPids(f, 'command'))).toEqual([true, true])
  })
})
