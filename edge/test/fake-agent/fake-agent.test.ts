import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'
import {
  client,
  methods,
  ndJsonStream,
  type AuthStatusUpdateNotification,
  type ClientContext,
  type NewSessionRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
} from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeAgent, type Scenario, type Step } from './scenario.js'

type Fake = Awaited<ReturnType<typeof fakeAgent>>

const fakes: Fake[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) await kill(child)
  // 一个清理抛错也不能耽误其余的
  const cleaned = await Promise.allSettled(fakes.splice(0).map((f) => f.cleanup()))
  for (const result of cleaned) if (result.status === 'rejected') throw result.reason
})

// 起 Node 进程的等待：机器忙的时候一秒不够
const slow = { timeout: 10_000 }

async function fake(scenario: Scenario = {}): Promise<Fake> {
  const created = await fakeAgent(scenario)
  fakes.push(created)
  return created
}

function exited(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode)
  return new Promise((done) => child.once('exit', (code) => done(code)))
}

/** 正常退出：关掉输入，等它自己走 */
async function leave(child: ChildProcess) {
  child.stdin!.end()
  await exited(child)
}

/** 杀掉整个进程组，剧本留下的子进程也一起走 */
async function kill(child: ChildProcess) {
  try {
    process.kill(-child.pid!, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
  await exited(child)
}

function launch(f: Fake) {
  const [file = '', ...args] = f.command
  // 和驱动一样放进自己的进程组
  const child = spawn(file, args, { env: { ...process.env, ...f.env }, detached: true })
  children.push(child)
  const output = { stderr: '' }
  child.stderr.on('data', (chunk: Buffer) => (output.stderr += chunk.toString()))
  return { child, output }
}

async function processStat(pid: number) {
  const text = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => undefined)
  const [state, parent, group] = text?.slice(text.lastIndexOf(')') + 2).split(' ') ?? []
  return {
    alive: state !== undefined && state !== 'Z',
    group: Number(group),
    parent: Number(parent),
  }
}

/** 按到达顺序收下东西，并能等某一条出现 */
function inbox<T>() {
  const items: T[] = []
  const waiters = new Set<() => void>()
  return {
    items,
    push(item: T) {
      items.push(item)
      for (const wake of waiters) wake()
    },
    async next(match: (item: T) => boolean = () => true): Promise<T> {
      for (;;) {
        const found = items.find(match)
        if (found !== undefined) return found
        await new Promise<void>((wake) => waiters.add(wake))
      }
    },
  }
}

type Answer = (
  request: RequestPermissionRequest,
  signal: AbortSignal,
) => Promise<RequestPermissionResponse>
const select =
  (optionId: string): Answer =>
  async () => ({ outcome: { outcome: 'selected', optionId } })

function connect(f: Fake, answer: Answer = select('yes')) {
  const { child, output } = launch(f)
  const updates = inbox<SessionUpdate>()
  const permissions = inbox<RequestPermissionRequest>()
  const auth = inbox<AuthStatusUpdateNotification>()
  const connection = client()
    .onRequest(methods.client.session.requestPermission, ({ params, signal }) => {
      permissions.push(params)
      return answer(params, signal)
    })
    .onNotification(methods.client.session.update, ({ params }) => updates.push(params.update))
    .onNotification(methods.client.auth.statusUpdate, ({ params }) => auth.push(params))
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)))
  return { child, output, updates, permissions, auth, agent: connection.agent }
}

async function initialized(f: Fake, answer?: Answer) {
  const c = connect(f, answer)
  await c.agent.request(methods.agent.initialize, { protocolVersion: 1 })
  return c
}

const where: NewSessionRequest = { cwd: '/work', mcpServers: [] }
const newSession = async (agent: ClientContext) =>
  (await agent.request(methods.agent.session.new, where)).sessionId
const prompt = (agent: ClientContext, sessionId: string, text = 'go') =>
  agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] })
const cancel = (agent: ClientContext, sessionId: string) =>
  agent.notify(methods.agent.session.cancel, { sessionId })

const chunk = (messageId: string, text: string, who = 'agent') => ({
  sessionUpdate: `${who}_message_chunk`,
  messageId,
  content: { type: 'text', text },
})
const chunks = (updates: SessionUpdate[]) =>
  updates.filter((u) => u.sessionUpdate === 'agent_message_chunk')
const joined = (updates: SessionUpdate[], messageId: string) =>
  updates
    .map((u) =>
      u.sessionUpdate === 'agent_message_chunk' &&
      u.messageId === messageId &&
      u.content.type === 'text'
        ? u.content.text
        : '',
    )
    .join('')
const summary = (options: SessionConfigOption[] | null | undefined) =>
  (options ?? []).map((o) => [o.id, o.category, o.currentValue])

const command = { command: 'ls -a', cwd: '/work' }
const diffs = [{ path: '/work/a.txt', oldText: null, newText: 'hello\n' }]
const diffContent = [{ type: 'diff', ...diffs[0], _meta: { kind: 'add' } }]

const editTurn: Step[] = [
  { do: 'message', id: 'm1', parts: ['I will ', 'create a file.'] },
  { do: 'tool', id: 't1', kind: 'edit', titles: ['Editing', 'Edit a.txt'], diffs },
  { do: 'permission', toolId: 't1', title: 'Edit a.txt' },
  { do: 'tool', id: 't1', kind: 'edit', titles: [], status: 'completed' },
  { do: 'tool', id: 't2', kind: 'execute', titles: ['ls -a'], command },
  { do: 'permission', toolId: 't2', title: 'ls -a', withCommand: true },
  { do: 'tool', id: 't2', kind: 'execute', titles: [], status: 'failed' },
  { do: 'permission', title: 'Allow network access' },
  { do: 'title', title: 'A new file' },
  { do: 'usage', used: 1200, size: 200000 },
  { do: 'message', id: 'm2', parts: ['Done.'] },
]

describe('fake agent', { timeout: 20_000 }, () => {
  it('holds a whole conversation', async () => {
    const f = await fake({ turns: [editTurn] })
    const c = connect(f)
    const init = await c.agent.request(methods.agent.initialize, { protocolVersion: 1 })
    expect(init.protocolVersion).toBe(1)
    expect(init.agentCapabilities?.loadSession).toBe(true)

    const offered = await c.agent.request(methods.agent.session.options, { cwd: '/work' })
    expect(summary(offered.configOptions)).toEqual([
      ['fake-model', 'model', 'fake-large'],
      ['fake-effort', 'thought_level', 'medium'],
      ['fake-permissions', 'mode', 'agent'],
    ])
    expect(await readdir(join(f.env.FAKE_AGENT_STATE!, 'sessions'))).toEqual([])

    const created = await c.agent.request(methods.agent.session.new, where)
    expect(created.configOptions).toEqual(offered.configOptions)

    expect(await prompt(c.agent, created.sessionId)).toEqual({
      stopReason: 'end_turn',
      usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10 },
    })
    expect(c.updates.items).toEqual([
      chunk('m1', 'I will '),
      chunk('m1', 'create a file.'),
      {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        kind: 'edit',
        title: 'Editing',
        status: 'in_progress',
        content: diffContent,
        locations: [{ path: '/work/a.txt' }],
      },
      { sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'Edit a.txt' },
      { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 't2',
        kind: 'execute',
        title: 'ls -a',
        status: 'in_progress',
        rawInput: command,
      },
      { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' },
      { sessionUpdate: 'session_info_update', title: 'A new file' },
      { sessionUpdate: 'usage_update', used: 1200, size: 200000 },
      chunk('m2', 'Done.'),
    ])

    // 改文件的审批不带内容；执行命令的审批重复 rawInput；别的内容靠 wire 写，不写就只有标题
    const [edit, run, sandbox] = c.permissions.items
    expect(edit?.toolCall).toEqual({
      toolCallId: 't1',
      title: 'Edit a.txt',
      kind: 'edit',
      locations: [{ path: '/work/a.txt' }],
      status: 'pending',
    })
    expect(run?.toolCall).toEqual({
      toolCallId: 't2',
      title: 'ls -a',
      kind: 'execute',
      status: 'pending',
      rawInput: command,
    })
    expect(sandbox?.toolCall).toEqual({
      toolCallId: expect.stringMatching(/^fake-permission-/),
      title: 'Allow network access',
      status: 'pending',
    })
    expect(edit?.options.map((o) => [o.optionId, o.kind])).toEqual([
      ['yes', 'allow_once'],
      ['yes-always', 'allow_always'],
      ['no', 'reject_once'],
    ])
    const answers = (await f.log()).filter((e) => e.method === 'session/request_permission')
    expect(answers.map((e) => [e.kind, e.result])).toEqual(
      Array(3).fill(['response', { outcome: { outcome: 'selected', optionId: 'yes' } }]),
    )

    // 剧本演完了就只回一句话
    c.updates.items.length = 0
    expect((await prompt(c.agent, created.sessionId)).stopReason).toBe('end_turn')
    expect(c.updates.items).toEqual([chunk('fake-reply-2', 'Done.')])
    expect(c.output.stderr).toBe('')
  })

  it('replays the title, each message and tool call once, then the usage', async () => {
    const f = await fake({ turns: [editTurn, [{ do: 'message', id: 'm3', parts: ['Again.'] }]] })
    const first = await initialized(f)
    const sessionId = await newSession(first.agent)
    await prompt(first.agent, sessionId, 'make a file')
    await kill(first.child)

    const second = await initialized(f)
    await second.agent.request(methods.agent.session.load, { sessionId, ...where })
    const replayed = second.updates.items.slice()
    expect(replayed).toEqual([
      { sessionUpdate: 'session_info_update', title: 'A new file' },
      chunk('user-1', 'make a file', 'user'),
      // 编号和实时收到的相同，文字是各片段拼起来的
      chunk('m1', joined(first.updates.items, 'm1')),
      {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        kind: 'edit',
        title: 'Edit a.txt',
        status: 'completed',
        content: diffContent,
        locations: [{ path: '/work/a.txt' }],
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 't2',
        kind: 'execute',
        title: 'ls -a',
        status: 'failed',
        rawInput: command,
      },
      chunk('m2', joined(first.updates.items, 'm2')),
    ])
    expect(joined(first.updates.items, 'm1')).toBe('I will create a file.')
    // 用量在 load 的应答之后才到
    await second.updates.next((u) => u.sessionUpdate === 'usage_update')
    expect(second.updates.items.slice(replayed.length)).toEqual([
      { sessionUpdate: 'usage_update', used: 1200, size: 200000 },
    ])
    expect(second.permissions.items).toEqual([])

    // 接着对话，演第二段
    second.updates.items.length = 0
    await prompt(second.agent, sessionId)
    expect(second.updates.items).toEqual([chunk('m3', 'Again.')])
  })

  it('sends only the usage after a session is resumed', async () => {
    const f = await fake({ turns: [editTurn] })
    const first = await initialized(f)
    const sessionId = await newSession(first.agent)
    await prompt(first.agent, sessionId)
    await kill(first.child)

    const second = await initialized(f)
    await second.agent.request(methods.agent.session.resume, { sessionId, ...where })
    expect(second.updates.items).toEqual([])
    await second.updates.next((u) => u.sessionUpdate === 'usage_update')
    expect(second.updates.items).toEqual([
      { sessionUpdate: 'usage_update', used: 1200, size: 200000 },
    ])
  })

  it('pauses before each replayed update when told to', async () => {
    const f = await fake()
    const first = await initialized(f)
    const sessionId = await newSession(first.agent)
    await prompt(first.agent, sessionId)
    await leave(first.child)
    await writeFile(f.env.FAKE_AGENT_SCENARIO!, JSON.stringify({ replayGapMs: 200 }))
    const second = await initialized(f)
    const started = Date.now()
    await second.agent.request(methods.agent.session.load, { sessionId, ...where })
    // 存下的是用户消息和回答两条
    expect(Date.now() - started).toBeGreaterThanOrEqual(400)
  })

  it('does not keep a session that never got a message', async () => {
    const f = await fake()
    const first = await initialized(f)
    const sessionId = await newSession(first.agent)
    await kill(first.child)
    const second = await initialized(f)
    for (const method of [methods.agent.session.load, methods.agent.session.resume]) {
      await expect(second.agent.request(method, { sessionId, ...where })).rejects.toMatchObject({
        code: -32002,
      })
    }
  })

  it('resumes without replaying and keeps the chosen options', async () => {
    const f = await fake()
    const first = await initialized(f)
    const sessionId = await newSession(first.agent)
    await first.agent.request(methods.agent.session.setConfigOption, {
      sessionId,
      configId: 'fake-model',
      value: 'fake-small',
    })
    await prompt(first.agent, sessionId)
    await kill(first.child)

    const second = await initialized(f)
    const resumed = await second.agent.request(methods.agent.session.resume, {
      sessionId,
      ...where,
    })
    expect(summary(resumed.configOptions)[0]).toEqual(['fake-model', 'model', 'fake-small'])
    expect(second.updates.items).toEqual([])
  })

  it('refuses an unknown option value without saying which option', async () => {
    const f = await fake()
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    for (const [configId, value] of [
      ['fake-model', 'gpt-nothing'],
      ['no-such-option', 'low'],
    ] as const) {
      const request = c.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId,
        value,
      })
      await expect(request).rejects.toMatchObject({ code: -32602, message: 'Invalid params' })
    }
  })

  it('drops the linked option while the trigger value is chosen', async () => {
    const f = await fake({
      linkedReset: { when: { option: 'fake-model', value: 'fake-small' }, drop: 'fake-effort' },
    })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    const set = async (configId: string, value: string) =>
      summary(
        (
          await c.agent.request(methods.agent.session.setConfigOption, {
            sessionId,
            configId,
            value,
          })
        ).configOptions,
      ).map(([id, , current]) => [id, current])

    await set('fake-effort', 'high')
    expect(await set('fake-model', 'fake-small')).toEqual([
      ['fake-model', 'fake-small'],
      ['fake-permissions', 'agent'],
    ])
    await expect(set('fake-effort', 'low')).rejects.toMatchObject({ code: -32602 })
    // 这一项回来时是默认值
    expect((await set('fake-model', 'fake-large'))[1]).toEqual(['fake-effort', 'medium'])
  })

  it('takes grouped choices and reports the errors it is told to', async () => {
    const f = await fake({
      options: [
        {
          id: 'm',
          name: 'Model',
          category: 'model',
          currentValue: 'a',
          options: [
            { group: 'g', name: 'G', options: [{ value: 'a', name: 'A' }] },
            { group: 'h', name: 'H', options: [{ value: 'b', name: 'B' }] },
          ],
        },
      ],
      errors: { options: { message: 'no options', details: 'why' } },
    })
    const c = await initialized(f)
    await expect(c.agent.request(methods.agent.session.options, where)).rejects.toMatchObject({
      message: 'Internal error: no options',
      data: { details: 'why' },
    })
    const sessionId = await newSession(c.agent)
    const set = { sessionId, configId: 'm', value: 'b' }
    await expect(
      c.agent.request(methods.agent.session.setConfigOption, set),
    ).resolves.toMatchObject({ configOptions: [{ currentValue: 'b' }] })
  })

  it('pushes changed options, and plays after_turn once the turn is answered', async () => {
    const f = await fake({
      turns: [
        [
          { do: 'set_option', option: 'fake-model', value: 'fake-small' },
          { do: 'after_turn', steps: [{ do: 'title', title: 'late' }] },
        ],
      ],
    })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    await prompt(c.agent, sessionId)
    await c.updates.next((u) => u.sessionUpdate === 'session_info_update')
    expect(c.updates.items.map((u) => u.sessionUpdate)).toEqual([
      'config_option_update',
      'session_info_update',
    ])
  })

  it('pushes the whole set before answering a change from the client', async () => {
    const c = await initialized(await fake())
    const sessionId = await newSession(c.agent)
    const set = { sessionId, configId: 'fake-model', value: 'fake-small' }
    const answer = await c.agent.request(methods.agent.session.setConfigOption, set)
    expect(c.updates.items).toEqual([
      { sessionUpdate: 'config_option_update', ...(answer as object) },
    ])
  })

  it('never answers the request it is told to be silent on', async () => {
    const c = await initialized(await fake({ silentOn: 'setOption' }))
    const sessionId = await newSession(c.agent)
    let answered = false
    const set = { sessionId, configId: 'fake-model', value: 'fake-small' }
    void c.agent.request(methods.agent.session.setConfigOption, set).then(
      () => (answered = true),
      () => {},
    )
    // 后发的请求已经应答，前一个还没有
    await c.agent.request(methods.agent.auth.status, {})
    expect(answered).toBe(false)
  })

  it('holds the answer to one value until the next message, without pushing', async () => {
    const c = await initialized(await fake({ holdSetOption: 'fake-small' }))
    const sessionId = await newSession(c.agent)
    const order: string[] = []
    const set = { sessionId, configId: 'fake-model', value: 'fake-small' }
    const held = c.agent
      .request(methods.agent.session.setConfigOption, set)
      .then(() => order.push('set'))
    await c.agent.request(methods.agent.auth.status, {})
    expect(order).toEqual([])
    await prompt(c.agent, sessionId).then(() => order.push('turn'))
    await held
    expect(order).toEqual(['set', 'turn'])
    expect(c.updates.items.map((u) => u.sessionUpdate)).toEqual(['agent_message_chunk'])
  })

  it('exits in the middle of a replay when told to', async () => {
    const f = await fake()
    const first = await initialized(f)
    const sessionId = await newSession(first.agent)
    await prompt(first.agent, sessionId)
    await leave(first.child)
    await writeFile(f.env.FAKE_AGENT_SCENARIO!, JSON.stringify({ replayExitAfter: 1 }))
    const second = await initialized(f)
    void second.agent.request(methods.agent.session.load, { sessionId, ...where }).catch(() => {})
    expect(await exited(second.child)).toBe(1)
    expect(second.updates.items.map((u) => u.sessionUpdate)).toEqual(['user_message_chunk'])
  })

  it('has a child in its group speak into the output after it is gone', async () => {
    const orphan: Step = {
      do: 'spawn_orphan',
      pidFile: 'orphan.pid',
      holdOutput: true,
      speakOn: 'speak',
    }
    const f = await fake({ turns: [[orphan, { do: 'exit', code: 0 }]] })
    const c = await initialized(f)
    void prompt(c.agent, await newSession(c.agent)).catch(() => {})
    await exited(c.child)
    const pid = Number(await readFile(join(f.dir, 'orphan.pid'), 'utf8'))
    expect(await processStat(pid)).toMatchObject({ alive: true, group: c.child.pid })
    await writeFile(join(f.dir, 'speak'), '')
    await c.permissions.next()
    expect(c.updates.items).toEqual([chunk('late', 'from the pipe')])
  })

  it('pushes the sign-in state before answering, or exits after answering, when told to', async () => {
    const pushing = await initialized(
      await fake({ auth: { state: 'not_required', pushFirst: true } }),
    )
    expect(await pushing.agent.request(methods.agent.auth.status, {})).toEqual({ state: 'unknown' })
    expect(pushing.auth.items).toEqual([{ state: 'not_required', accounts: [] }])

    const auth = { state: 'unknown', exitAfterStatus: true } as const
    const leaving = await initialized(await fake({ auth }))
    expect(await leaving.agent.request(methods.agent.auth.status, {})).toEqual({ state: 'unknown' })
    expect(await exited(leaving.child)).toBe(0)
  })

  it('leaves a child in its own group holding the output, when told to', async () => {
    const orphan: Step = { do: 'spawn_orphan', pidFile: 'orphan.pid', ownGroup: true }
    const f = await fake({ turns: [[orphan, { do: 'exit', code: 0 }]] })
    const c = await initialized(f)
    let closed = false
    c.child.stdout.on('close', () => (closed = true))
    void prompt(c.agent, await newSession(c.agent)).catch(() => {})
    await exited(c.child)
    const pid = Number(await readFile(join(f.dir, 'orphan.pid'), 'utf8'))
    expect(await processStat(pid)).toMatchObject({ alive: true, group: pid })
    expect(closed).toBe(false)
    await f.cleanup()
    expect((await processStat(pid)).alive).toBe(false)
  })

  it('answers a status query at once when told to, and never when unknown', async () => {
    const known = await initialized(
      await fake({ auth: { state: 'not_required', immediate: true } }),
    )
    expect(await known.agent.request(methods.agent.auth.status, {})).toEqual({
      state: 'not_required',
    })
    const unknown = await initialized(await fake({ auth: { state: 'unknown' } }))
    await unknown.agent.request(methods.agent.auth.status, {})
    expect(await unknown.agent.request(methods.agent.auth.status, {})).toEqual({ state: 'unknown' })
    expect([...known.auth.items, ...unknown.auth.items]).toEqual([])
  })

  it('knows the sign-in state only some time after initialize', async () => {
    const f = await fake({ auth: { state: 'authenticated', plan: 'Fake Pro' } })
    const c = await initialized(f)
    expect(await c.agent.request(methods.agent.auth.status, {})).toEqual({ state: 'unknown' })
    expect(await c.auth.next()).toEqual({
      state: 'authenticated',
      accounts: [{ label: 'Fake Pro', active: true, email: 'fake-user@example.com' }],
    })
    expect(await c.agent.request(methods.agent.auth.status, {})).toEqual({ state: 'authenticated' })
    expect(c.auth.items).toHaveLength(1)
  })

  it('pushes the sign-in state to a client that only listens', async () => {
    const f = await fake({ auth: { state: 'unauthenticated' } })
    const c = await initialized(f)
    expect(await c.auth.next()).toEqual({ state: 'unauthenticated', accounts: [] })
  })

  it('refuses a new session when signed out', async () => {
    const f = await fake({ auth: { state: 'unauthenticated' } })
    const c = await initialized(f)
    await expect(newSession(c.agent)).rejects.toMatchObject({ code: -32000 })
  })

  it('ends a cancelled turn while an approval is pending', async () => {
    let release = () => {}
    const cancelled = new Promise<void>((done) => (release = done))
    const f = await fake({
      turns: [
        [
          { do: 'tool', id: 't1', kind: 'execute', titles: ['ls'], command },
          { do: 'permission', toolId: 't1', title: 'ls', withCommand: true },
          { do: 'message', id: 'm1', parts: ['not reached'] },
        ],
      ],
    })
    const c = await initialized(f, async () => {
      await cancelled
      return { outcome: { outcome: 'cancelled' } }
    })
    const sessionId = await newSession(c.agent)
    const turn = prompt(c.agent, sessionId)
    await c.permissions.next()
    await cancel(c.agent, sessionId)
    release()
    expect((await turn).stopReason).toBe('cancelled')
    expect(c.updates.items.at(-1)).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'failed',
    })
    expect(chunks(c.updates.items)).toEqual([])
    await vi.waitFor(async () => {
      const answer = (await f.log()).find((e) => e.method === 'session/request_permission')
      expect(answer?.result).toEqual({ outcome: { outcome: 'cancelled' } })
    })
  })

  it('stops in the middle of a tool step when cancelled', async () => {
    // 这个标题大到要分很多次才写得完，取消一定在它写完之前读到
    const huge = 'x'.repeat(4 * 1024 * 1024)
    const f = await fake({
      turns: [
        [
          {
            do: 'tool',
            id: 't1',
            kind: 'execute',
            titles: ['first', huge, 'never sent'],
            status: 'completed',
          },
        ],
      ],
    })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    const turn = prompt(c.agent, sessionId)
    await c.updates.next((u) => u.sessionUpdate === 'tool_call')
    await cancel(c.agent, sessionId)
    expect((await turn).stopReason).toBe('cancelled')
    expect(c.updates.items.slice(1)).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 't1', title: huge },
      { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed' },
    ])
  })

  const approvalTurn: Step[] = [
    { do: 'permission', title: 'Allow network access', withdrawOn: 'withdraw' },
    { do: 'message', id: 'm1', parts: ['moving on'] },
  ]
  const approvalEntries = async (f: Fake) =>
    (await f.log()).filter((e) => e.method === 'session/request_permission')

  it('withdraws an unanswered approval and goes on', async () => {
    const f = await fake({ turns: [approvalTurn] })
    let withdrawn = false
    const c = await initialized(
      f,
      (_request, signal) =>
        new Promise((done) =>
          signal.addEventListener('abort', () => {
            withdrawn = true
            done({ outcome: { outcome: 'cancelled' } })
          }),
        ),
    )
    const turn = prompt(c.agent, await newSession(c.agent))
    await c.permissions.next()
    await writeFile(join(f.dir, 'withdraw'), '')
    expect((await turn).stopReason).toBe('end_turn')
    expect(chunks(c.updates.items)).toEqual([chunk('m1', 'moving on')])
    expect(withdrawn).toBe(true)
    expect((await approvalEntries(f))[0]).toMatchObject({ kind: 'withdrawn' })
  })

  it('keeps an answer that came before the withdrawal', async () => {
    const f = await fake({ turns: [approvalTurn] })
    let withdrawn = false
    const c = await initialized(f, async (request, signal) => {
      signal.addEventListener('abort', () => (withdrawn = true))
      return select('yes')(request, signal)
    })
    expect((await prompt(c.agent, await newSession(c.agent))).stopReason).toBe('end_turn')
    await writeFile(join(f.dir, 'withdraw'), '')
    expect((await approvalEntries(f)).map((e) => e.kind)).toEqual(['response'])
    expect(withdrawn).toBe(false)
  })

  it('goes on without the answer when the step says not to wait', async () => {
    const f = await fake({
      turns: [
        [
          { do: 'permission', title: 'Allow network access', noWait: true },
          { do: 'message', id: 'm1', parts: ['moving on'] },
        ],
      ],
    })
    const c = await initialized(f, () => new Promise(() => {}))
    expect((await prompt(c.agent, await newSession(c.agent))).stopReason).toBe('end_turn')
    expect(chunks(c.updates.items)).toEqual([chunk('m1', 'moving on')])
  })

  it('reports the protocol version the scenario asks for', async () => {
    const c = connect(await fake({ protocolVersion: 2 }))
    const init = await c.agent.request(methods.agent.initialize, { protocolVersion: 1 })
    expect(init.protocolVersion).toBe(2)
  })

  it.each([
    ['wait', { do: 'wait' }],
    ['gate', { do: 'gate', file: 'never' }],
  ] as const)('ends a cancelled turn at once during %s', async (_name, step) => {
    const f = await fake({ turns: [[{ do: 'message', id: 'm1', parts: ['on it'] }, step]] })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    const turn = prompt(c.agent, sessionId)
    await c.updates.next()
    await cancel(c.agent, sessionId)
    expect((await turn).stopReason).toBe('cancelled')
  })

  it('carries on after ignore_cancel', async () => {
    const f = await fake({
      turns: [
        [
          { do: 'ignore_cancel' },
          { do: 'message', id: 'm1', parts: ['still here'] },
          { do: 'gate', file: 'go' },
          { do: 'message', id: 'm2', parts: ['finished'] },
        ],
      ],
    })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    const turn = prompt(c.agent, sessionId)
    await c.updates.next()
    await cancel(c.agent, sessionId)
    // 这次往返说明取消已经被读到了
    await c.agent.request(methods.agent.session.options, { cwd: '/work' })
    await writeFile(join(f.dir, 'go'), '')
    expect((await turn).stopReason).toBe('end_turn')
    expect(chunks(c.updates.items).at(-1)).toEqual(chunk('m2', 'finished'))
  })

  it('never ends a hanging turn', async () => {
    const f = await fake({ turns: [[{ do: 'message', id: 'm1', parts: ['hm'] }, { do: 'hang' }]] })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    let ended = false
    void prompt(c.agent, sessionId).then(
      () => (ended = true),
      () => {},
    )
    await c.updates.next()
    await cancel(c.agent, sessionId)
    await c.agent.request(methods.agent.session.options, { cwd: '/work' })
    expect(ended).toBe(false)
    c.child.stdin.end()
    expect(await exited(c.child)).toBe(0)
  })

  it('passes a gate whose file already exists', async () => {
    const f = await fake({
      turns: [
        [
          { do: 'gate', file: 'go' },
          { do: 'message', id: 'm1', parts: ['through'] },
        ],
      ],
    })
    await writeFile(join(f.dir, 'go'), '')
    const c = await initialized(f)
    await prompt(c.agent, await newSession(c.agent))
    expect(c.updates.items).toEqual([chunk('m1', 'through')])
  })

  it('fails the prompt on a fail step', async () => {
    const f = await fake({ turns: [[{ do: 'fail', message: 'model overloaded' }]] })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    await expect(prompt(c.agent, sessionId)).rejects.toMatchObject({
      code: -32603,
      message: 'Internal error: model overloaded',
    })
    expect((await prompt(c.agent, sessionId)).stopReason).toBe('end_turn')
  })

  it('stops on a cancelled approval even without a session/cancel notification', async () => {
    // 边缘程序正常停止时只退回等待中的审批，随后就关掉适配器。
    const f = await fake({
      turns: [
        [
          { do: 'permission', title: 'read a file' },
          { do: 'message', id: 'm1', parts: ['never said'] },
        ],
      ],
    })
    const c = await initialized(f, async () => ({ outcome: { outcome: 'cancelled' } }))
    expect((await prompt(c.agent, await newSession(c.agent))).stopReason).toBe('cancelled')
    expect(chunks(c.updates.items)).toEqual([])
  })

  it('ends the turn when an approval is rejected', async () => {
    const f = await fake({
      turns: [
        [
          { do: 'tool', id: 't1', kind: 'execute', titles: ['ls -a'], command },
          { do: 'permission', toolId: 't1', title: 'ls -a', withCommand: true },
          { do: 'message', id: 'm1', parts: ['never said'] },
        ],
      ],
    })
    const c = await initialized(f, select('no'))
    expect((await prompt(c.agent, await newSession(c.agent))).stopReason).toBe('cancelled')
    expect(chunks(c.updates.items)).toEqual([])
    expect(c.updates.items.at(-1)).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'failed',
    })
  })

  it('keeps what has no id out of the replay', async () => {
    const f = await fake({
      turns: [
        [
          { do: 'message', parts: ['Cannot reach the service.'] },
          { do: 'fail', dataMessage: 'The turn failed.' },
        ],
      ],
    })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    await expect(prompt(c.agent, sessionId)).rejects.toMatchObject({
      code: -32603,
      message: 'Internal error',
      data: { message: 'The turn failed.' },
    })
    const content = { type: 'text', text: 'Cannot reach the service.' }
    expect(c.updates.items).toEqual([{ sessionUpdate: 'agent_message_chunk', content }])
    await kill(c.child)

    const again = await initialized(f)
    await again.agent.request(methods.agent.session.load, { sessionId, ...where })
    expect(again.updates.items).toEqual([chunk('user-1', 'go', 'user')])
  })

  it('exits with the given code after sending what came before', async () => {
    const f = await fake({
      turns: [
        [
          { do: 'message', id: 'm1', parts: ['bye'] },
          { do: 'exit', code: 7 },
        ],
      ],
    })
    const c = await initialized(f)
    void prompt(c.agent, await newSession(c.agent)).catch(() => {})
    expect(await exited(c.child)).toBe(7)
    expect(await c.updates.next()).toEqual(chunk('m1', 'bye'))
  })

  it('exits when its input closes', async () => {
    const c = await initialized(await fake())
    c.child.stdin.end()
    expect(await exited(c.child)).toBe(0)
  })

  it('leaves a child that ignores SIGTERM in its process group', async () => {
    const f = await fake({
      turns: [[{ do: 'spawn_orphan', pidFile: 'orphan.pid' }, { do: 'wait' }]],
    })
    const c = await initialized(f)
    void prompt(c.agent, await newSession(c.agent)).catch(() => {})
    const pidFile = join(f.dir, 'orphan.pid')
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), slow)
    const pid = Number(await readFile(pidFile, 'utf8'))
    const stat = () => processStat(pid)
    expect(await stat()).toMatchObject({ alive: true, group: c.child.pid })

    process.kill(-c.child.pid!, 'SIGTERM')
    await exited(c.child)
    expect((await stat()).alive).toBe(true)

    await f.cleanup()
    expect((await stat()).alive).toBe(false)
  })

  it('does not clean up a child of another fake even if the list of tokens was copied', async () => {
    const step: Step = { do: 'spawn_orphan', pidFile: 'orphan.pid', ownGroup: true }
    const owner = await fake({ turns: [[step, { do: 'exit', code: 0 }]] })
    const other = await fake()
    const c = await initialized(owner)
    void prompt(c.agent, await newSession(c.agent)).catch(() => {})
    expect(await exited(c.child)).toBe(0)
    const pid = Number(await readFile(join(owner.dir, 'orphan.pid'), 'utf8'))
    const list = (f: Fake) => join(f.dir, 'state', 'orphans.jsonl')
    await writeFile(list(other), await readFile(list(owner)))
    await other.cleanup()
    expect((await processStat(pid)).alive).toBe(true)
    await owner.cleanup()
    expect((await processStat(pid)).alive).toBe(false)
  })

  it('leaves nothing behind after spawn_orphan has played twice', async () => {
    const spawnTurn: Step[] = [
      { do: 'spawn_orphan', pidFile: 'orphan.pid' },
      { do: 'message', id: 'm1', parts: ['spawned'] },
    ]
    const f = await fake({ turns: [spawnTurn, spawnTurn] })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    const spawned = async () => {
      await prompt(c.agent, sessionId)
      return Number(await readFile(join(f.dir, 'orphan.pid'), 'utf8'))
    }
    const first = await spawned()
    const second = await spawned()
    expect(second).not.toBe(first)
    expect((await processStat(second)).alive).toBe(true)

    // 只结束 agent 自己，子进程留给 cleanup 收
    c.child.stdin.end()
    await exited(c.child)
    await f.cleanup()
    expect((await processStat(first)).alive).toBe(false)
    expect((await processStat(second)).alive).toBe(false)
  })

  it('does not answer initialize when told to hang at startup', async () => {
    const f = await fake({ startup: 'hang' })
    const c = connect(f)
    let answered = false
    void c.agent.request(methods.agent.initialize, { protocolVersion: 1 }).then(
      () => (answered = true),
      () => {},
    )
    await vi.waitFor(async () => expect(await f.log()).toHaveLength(1), slow)
    c.child.stdin.end()
    expect(await exited(c.child)).toBe(0)
    expect(answered).toBe(false)
  })

  it('exits at once when told to at startup', async () => {
    const { child } = launch(await fake({ startup: 'exit' }))
    expect(await exited(child)).toBe(1)
  })

  it.each([
    ['an unknown step', { turns: [[{ do: 'dance' }]] }, 'unknown step "dance"'],
    ['a missing field', { turns: [[{ do: 'message', id: 'm1' }]] }, 'message needs "parts"'],
    [
      'a mistyped field',
      { turns: [[{ do: 'permission', toolId: 't', title: 'x', withComand: true }]] },
      'permission does not take "withComand"',
    ],
    [
      'an arbitrary command',
      { turns: [[{ do: 'perform', action: 'ls' }]] },
      'perform has a bad "action"',
    ],
    ['an unknown key', { turn: [] }, 'scenario does not take "turn"'],
    [
      'a diff without its old text',
      { turns: [[{ do: 'tool', id: 't', kind: 'edit', titles: ['x'], diffs: [{ path: 'a' }] }]] },
      'tool has a bad "diffs"',
    ],
    ['a half-written option', { options: [{ id: 'm' }] }, 'scenario has a bad "options"'],
    [
      'a half-written link',
      { linkedReset: { when: {}, drop: 'x' } },
      'scenario has a bad "linkedReset"',
    ],
  ])('rejects a script with %s', async (_name, scenario, message) => {
    const f = await fake(scenario as unknown as Scenario)
    const { child, output } = launch(f)
    expect(await exited(child)).toBe(2)
    await vi.waitFor(() => expect(output.stderr).toContain(message))
    await expect(f.log()).rejects.toThrow(message)
    await expect(f.cleanup()).rejects.toThrow(message)
    expect(existsSync(f.dir)).toBe(false)
  })

  it.each<[string, Step[], string]>([
    [
      'an approval that needs a command the tool does not have',
      [
        { do: 'tool', id: 't1', kind: 'edit', titles: ['x'] },
        { do: 'permission', toolId: 't1', title: 'x', withCommand: true },
      ],
      'no command for tool "t1"',
    ],
    [
      'an approval for a tool call that does not exist',
      [{ do: 'permission', toolId: 't9', title: 'x' }],
      'no tool call "t9" in this turn',
    ],
    [
      'a child of a tool call that does not exist',
      [{ do: 'spawn_orphan', pidFile: 'orphan.pid', toolId: 't9' }],
      'no tool call "t9" in this turn',
    ],
    [
      'a new tool call without a title',
      [{ do: 'tool', id: 't1', kind: 'edit', titles: [] }],
      'tool "t1" needs a title',
    ],
    [
      'a child that cannot write its pid',
      [{ do: 'spawn_orphan', pidFile: 'no-such-dir/orphan.pid' }],
      'spawn_orphan could not write',
    ],
  ])('reports %s to the test', async (_name, turn, message) => {
    const f = await fake({ turns: [turn] })
    const c = await initialized(f)
    void prompt(c.agent, await newSession(c.agent)).catch(() => {})
    expect(await exited(c.child)).toBe(2)
    await expect(f.log()).rejects.toThrow(message)
    await expect(f.cleanup()).rejects.toThrow(message)
  })

  it('refuses real actions outside its private directory before asking for approval', async () => {
    const f = await fake({ turns: [[{ do: 'perform', action: 'approved' }]] })
    const c = await initialized(f)
    await expect(prompt(c.agent, await newSession(c.agent))).rejects.toThrow()
    expect(c.permissions.items).toHaveLength(0)
  })

  it('kills the children before cleanup reports a mistake', async () => {
    const f = await fake({
      turns: [
        [
          { do: 'spawn_orphan', pidFile: 'orphan.pid' },
          { do: 'gate', file: 'go' },
          { do: 'permission', toolId: 't9', title: 'x' },
        ],
      ],
    })
    const c = await initialized(f)
    void prompt(c.agent, await newSession(c.agent)).catch(() => {})
    const pidFile = join(f.dir, 'orphan.pid')
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), slow)
    const pid = Number(await readFile(pidFile, 'utf8'))
    await writeFile(join(f.dir, 'go'), '')
    await exited(c.child)
    await expect(f.cleanup()).rejects.toThrow('no tool call "t9"')
    expect((await processStat(pid)).alive).toBe(false)
    expect(existsSync(f.dir)).toBe(false)
  })

  it.each([
    [{}, 'codex-cli 0.200.0\n'],
    [{ cliVersion: '0.1.0' }, 'codex-cli 0.1.0\n'],
  ])('provides a CLI that reports its version (%j)', async (scenario, expected) => {
    const f = await fake(scenario)
    const { stdout } = await promisify(execFile)(f.cliPath, ['--version'])
    expect(stdout).toBe(expected)
  })
})

/** 用新的进程加载会话，返回它重放的；标题不算 */
async function replayOf(f: Fake, sessionId: string): Promise<SessionUpdate[]> {
  const { child, agent, updates } = await initialized(f)
  await agent.request(methods.agent.session.load, { sessionId, ...where })
  const replayed = updates.items.filter((u) => u.sessionUpdate !== 'session_info_update')
  await leave(child)
  return replayed
}

describe('what is left of a turn that was cut short', { timeout: 20_000 }, () => {
  const run: Step = { do: 'tool', id: 't1', kind: 'execute', titles: ['sleep'], command }
  const say = (id: string, text: string): Step => ({ do: 'message', id, parts: [text] })
  // 标题到了，前面的就都演过了
  const here: Step[] = [
    { do: 'usage', used: 1, size: 2 },
    { do: 'title', title: 'here' },
    { do: 'gate', file: 'never' },
  ]
  const user = chunk('user-1', 'go', 'user')
  const endings = { 'is killed': kill, 'ends in order': leave }

  async function cutShort(steps: Step[], ending: keyof typeof endings) {
    const f = await fake({ turns: [[...steps, ...here]] })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    void prompt(c.agent, sessionId).catch(() => {})
    await c.updates.next((u) => u.sessionUpdate === 'session_info_update')
    await endings[ending](c.child)
    return replayOf(f, sessionId)
  }

  it('has a running tool call as failed when it ends in order, but not when it is killed', async () => {
    const steps = [say('m1', 'Running.'), run]
    const before = [user, chunk('m1', 'Running.')]
    expect(await cutShort(steps, 'is killed')).toEqual(before)
    expect(await cutShort(steps, 'ends in order')).toEqual([
      ...before,
      expect.objectContaining({ toolCallId: 't1', status: 'failed', rawInput: command }),
    ])
  })

  it.each(Object.keys(endings) as (keyof typeof endings)[])(
    'has no part of a message that was not finished, when it %s',
    async (ending) => {
      const steps = [say('m1', 'Look.'), say('m2', 'half '), say('m2', 'a sentence')]
      expect(await cutShort(steps, ending)).toEqual([user, chunk('m1', 'Look.')])
    },
  )

  it.each<[string, Step[], boolean]>([
    ['nothing has happened', [], false],
    ['a message is being written', [say('m1', 'half')], false],
    ['a tool call is running', [run], false],
    ['a message is finished', [say('m1', 'Look.'), run], true],
    ['a tool call has ended', [{ ...run, status: 'failed' }], true],
  ])('has the message of the user late: killed when %s', async (_, steps, stored) => {
    const replayed = await cutShort(steps, 'is killed')
    expect(replayed.filter((u) => u.sessionUpdate === 'user_message_chunk')).toEqual(
      stored ? [user] : [],
    )
  })

  it('has the message of the user when it ends in order', async () => {
    expect(await cutShort([], 'ends in order')).toEqual([user])
  })

  it('has a running tool call as failed when the agent exits by itself', async () => {
    const f = await fake({ turns: [[run, { do: 'exit', code: 3 }]] })
    const c = await initialized(f)
    const sessionId = await newSession(c.agent)
    void prompt(c.agent, sessionId).catch(() => {})
    await exited(c.child)
    expect(await replayOf(f, sessionId)).toEqual([
      user,
      expect.objectContaining({ toolCallId: 't1', status: 'failed' }),
    ])
  })

  it('has a message that goes on after a tool call only as far as it was finished', async () => {
    const steps: Step[] = [
      say('m1', 'before'),
      { ...run, status: 'completed' },
      say('m1', ' after'),
    ]
    expect(await cutShort(steps, 'ends in order')).toEqual([
      user,
      chunk('m1', 'before'),
      expect.objectContaining({ toolCallId: 't1', status: 'completed' }),
    ])
  })
})

describe('a session that is open', { timeout: 20_000 }, () => {
  const inUse = (threadId: string) => ({
    code: -32600,
    message: expect.stringContaining('in use by another Codex client'),
    data: { reason: 'thread_active_writer', threadId, details: expect.any(String) },
  })
  const load = (agent: ClientContext, sessionId: string) =>
    agent.request(methods.agent.session.load, { sessionId, ...where })
  const resume = (agent: ClientContext, sessionId: string) =>
    agent.request(methods.agent.session.resume, { sessionId, ...where })

  it('cannot be opened by another process until its own is gone', async () => {
    const f = await fake({ turns: [[], [{ do: 'gate', file: 'go' }]] })
    const first = await initialized(f)
    const second = await initialized(f)
    const sessionId = await newSession(first.agent)
    await prompt(first.agent, sessionId)
    // 没有回合的时候也占着
    await expect(load(second.agent, sessionId)).rejects.toMatchObject(inUse(sessionId))
    const turn = prompt(first.agent, sessionId)
    await expect(resume(second.agent, sessionId)).rejects.toMatchObject(inUse(sessionId))
    await writeFile(join(f.dir, 'go'), '')
    expect((await turn).stopReason).toBe('end_turn')
    await expect(load(second.agent, sessionId)).rejects.toMatchObject(inUse(sessionId))

    await kill(first.child)
    await load(second.agent, sessionId)
    const third = await initialized(f)
    await expect(resume(third.agent, sessionId)).rejects.toMatchObject(inUse(sessionId))
    await leave(second.child)
    await resume(third.agent, sessionId)
    expect((await prompt(third.agent, sessionId)).stopReason).toBe('end_turn')
  })

  it('is given up as soon as the input closes, also by a process that stays', async () => {
    const say = (id: string): Step => ({ do: 'message', id, parts: ['x'] })
    const turn: Step[] = [say('m1'), { do: 'gate', file: 'go' }, say('m2')]
    const f = await fake({ linger: 3000, turns: [turn] })
    const [first, second] = [await initialized(f), await initialized(f)]
    const sessionId = await newSession(first.agent)
    void prompt(first.agent, sessionId).catch(() => {})
    await first.updates.next((u) => u.sessionUpdate === 'agent_message_chunk')
    first.child.stdin.end()
    await vi.waitFor(() => load(second.agent, sessionId), slow)
    expect(first.child.exitCode).toBeNull()
    expect(second.updates.items).toEqual([chunk('user-1', 'go', 'user')])
    // 不再占着的那个接着演，把 m1 说完了，也不能盖掉别人存的
    await prompt(second.agent, sessionId, 'more')
    await writeFile(join(f.dir, 'go'), '')
    await exited(first.child)
    const file = join(f.dir, 'state', 'sessions', `${sessionId}.json`)
    expect(await readFile(file, 'utf8')).toContain('more')
  })
})

describe('a CLI that is gone', { timeout: 20_000 }, () => {
  it.each([
    [null, 'SIGKILL', 'was killed by SIGKILL'],
    [3, null, 'exited with code 3'],
  ])(
    'fails the turn (exit code %s, signal %s), the agent goes on',
    async (exitCode, signal, how) => {
      const f = await fake({
        turns: [
          [
            { do: 'message', id: 'm1', parts: ['Running.'] },
            { do: 'tool', id: 't1', kind: 'execute', titles: ['sleep'], command },
            { do: 'cli_gone', exitCode, signal },
          ],
        ],
      })
      const c = await initialized(f)
      const sessionId = await newSession(c.agent)
      const failure = await prompt(c.agent, sessionId).catch((error: unknown) => error)
      expect(failure).toMatchObject({ code: 1001, data: { exitCode, signal, restartable: true } })
      // 和真实的一样，后面带着 CLI 的错误输出
      expect((failure as Error).message).toMatch(new RegExp(`app-server ${how}.*\n.*secret`))
      expect(c.updates.items.at(-1)).toEqual({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'failed',
      })
      // 锁跟着 CLI 走了；它没能存下在跑的工具调用
      expect(await replayOf(f, sessionId)).toEqual([
        chunk('user-1', 'go', 'user'),
        chunk('m1', 'Running.'),
      ])
      expect((await prompt(c.agent, sessionId)).stopReason).toBe('end_turn')
    },
  )
})

describe('a command of a tool call that is left behind', { timeout: 20_000 }, () => {
  const turn: Step[] = [
    { do: 'tool', id: 't1', kind: 'execute', titles: ['sleep'], command },
    { do: 'spawn_orphan', pidFile: 'orphan.pid', toolId: 't1' },
    { do: 'exit', code: 0 },
  ]

  async function leftBehind() {
    const f = await fake({ turns: [turn] })
    const c = await initialized(f)
    void prompt(c.agent, await newSession(c.agent)).catch(() => {})
    await exited(c.child)
    const pid = Number(await readFile(join(f.dir, 'orphan.pid'), 'utf8'))
    return { f, adapter: c.child.pid, pid, shell: (await processStat(pid)).parent }
  }

  it('is a shell with its child, in a group of its own, marked with the id', async () => {
    const { f, adapter, pid, shell } = await leftBehind()
    for (const one of [shell, pid]) {
      const environment = (await readFile(`/proc/${one}/environ`, 'utf8')).split('\0')
      expect(environment).toContain('CODEX_TOOL_CALL_ID=t1')
      expect(await processStat(one)).toMatchObject({ alive: true, group: shell })
      process.kill(one, 'SIGTERM')
    }
    expect(shell).not.toBe(adapter)
    // 两个都不理 SIGTERM；子进程没了，shell 接着跑下一条
    const next = join(f.dir, 'orphan.pid.next')
    expect([existsSync(next), (await processStat(pid)).alive]).toEqual([false, true])
    process.kill(pid, 'SIGKILL')
    await vi.waitFor(() => expect(existsSync(next)).toBe(true), slow)
  })

  it('is gone after cleanup', async () => {
    const { f, pid, shell } = await leftBehind()
    await f.cleanup()
    expect((await processStat(pid)).alive).toBe(false)
    expect((await processStat(shell)).alive).toBe(false)
  })
})
