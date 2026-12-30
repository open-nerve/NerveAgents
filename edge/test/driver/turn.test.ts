import { execFile } from 'node:child_process'
import { chmod, readFile, readlink, writeFile } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { codexProfile } from '../../src/agents/codex.js'
import { Translator } from '../../src/driver/acp/translate.js'
import type { Step } from '../fake-agent/scenario.js'
import { alive, cleanup, fake, open, openOn, driverOf, reader, slow, type Fake } from './helpers.js'

afterEach(async () => {
  vi.unstubAllEnvs()
  await cleanup()
})

const adapterPid = async (f: Fake) => (await f.log())[0]!.pid

/** 假 agent 收到的对审批的回答 */
async function answers(f: Fake, count: number) {
  return vi.waitFor(async () => {
    const found = (await f.log()).filter(
      (e) => e.method === 'session/request_permission' && e.kind === 'response',
    )
    expect(found).toHaveLength(count)
    return found.map((e) => e.result ?? e.error)
  }, slow)
}

const selected = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } })
const command = { command: 'ls -a', cwd: '/work' }
const diffs = [{ path: '/work/a.txt', oldText: 'before\n', newText: 'after\n' }]
const run: Step = { do: 'tool', id: 't1', kind: 'execute', titles: ['ls -a'], command }
const ask: Step = { do: 'permission', toolId: 't1', title: 'ls -a', withCommand: true }
const options = [
  { optionId: 'yes', kind: 'allow_once', label: 'Allow once' },
  { optionId: 'yes-always', kind: 'allow_always', label: 'Always allow' },
  { optionId: 'no', kind: 'reject_once', label: 'Reject' },
]
const unknownCall = expect.objectContaining({
  type: 'activity',
  summary: expect.objectContaining({ status: 'unknown' }),
})
const usage = { totalTokens: 30, inputTokens: 20, outputTokens: 10 }

describe('opening a session', { timeout: 20_000 }, () => {
  it('starts the adapter in its own group, in the directory, pointing at the CLI', async () => {
    const { f, session } = await open()
    const pid = await adapterPid(f)
    expect(session.nativeSessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(session.options.model?.current).toBe('fake-large')
    expect(await readlink(`/proc/${pid}/cwd`)).toBe(f.dir)
    const environment = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0')
    expect(environment).toContain(`CODEX_PATH=${f.cliPath}`)
    expect(environment).toContain(`PATH=${process.env.PATH}`)
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    expect(Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2])).toBe(pid)
    const [initialize, create] = await f.log()
    expect(initialize?.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })
    expect(create?.params).toEqual({ cwd: f.dir, mcpServers: [] })
  })

  it('leaves no process behind after close, and ends the events', async () => {
    const orphan: Step = { do: 'spawn_orphan', pidFile: 'orphan' }
    const { f, session, until, ended } = await open({ turns: [[orphan]] })
    session.prompt('go')
    await until('turn_end')
    const pids = [await adapterPid(f), Number(await readFile(join(f.dir, 'orphan'), 'utf8'))]
    await session.close()
    await session.close()
    expect(await ended()).toBe(true)
    await vi.waitFor(async () => {
      expect(await Promise.all(pids.map(alive))).toEqual([false, false])
    }, slow)
  })

  it.each([
    ['the adapter exits', { startup: 'exit' }, 'adapter_exited', /code 1/],
    ['another protocol version', { protocolVersion: 2 }, 'adapter_exited', /version 2/],
    ['not signed in', { auth: { state: 'unauthenticated' } }, 'agent_not_signed_in', /./],
  ] as const)('fails when %s', async (_name, scenario, code, message) => {
    const f = await fake(scenario)
    await expect(driverOf(f).open({ cwd: f.dir })).rejects.toMatchObject({
      code,
      message: expect.stringMatching(message),
    })
    const pids = [...new Set((await f.log()).map((e) => e.pid))]
    expect(await Promise.all(pids.map(alive))).not.toContain(true)
  })

  it('fails when the adapter cannot be started', async () => {
    const f = await fake()
    const driver = driverOf(f, {}, { adapterCommand: [join(f.dir, 'missing')] })
    await expect(driver.open({ cwd: f.dir })).rejects.toMatchObject({
      code: 'adapter_exited',
      message: expect.stringContaining('ENOENT'),
    })
  })
})

describe('turns', { timeout: 20_000 }, () => {
  it('turns a whole turn into events, in order', async () => {
    const { session, until } = await open({
      turns: [
        [
          { do: 'message', id: 'm1', parts: ['I will ', 'edit.'] },
          {
            do: 'tool',
            id: 't1',
            kind: 'edit',
            titles: ['Editing', 'Edit a.txt'],
            status: 'completed',
          },
          { do: 'message', id: 'm2', parts: ['Done.'] },
          { do: 'title', title: 'A new file' },
          { do: 'usage', used: 1200, size: 200000 },
        ],
      ],
    })
    session.prompt('go')
    const events = await until('turn_end')
    const calls = events.filter((e) => e.type === 'activity')
    expect(calls.map((e) => e.callKey)).toEqual([expect.any(String), calls[0]!.callKey])
    expect(JSON.stringify(calls)).not.toContain('Edit')
    expect(events).toMatchObject([
      { type: 'message_delta', messageId: 'm1', text: 'I will ' },
      { type: 'message_delta', messageId: 'm1', text: 'edit.' },
      { type: 'message_done', messageId: 'm1' },
      {
        type: 'activity',
        first: true,
        summary: { action: 'change_file', status: 'running' },
        ref: { itemId: 't1', threadId: session.nativeSessionId },
      },
      { type: 'activity', first: false, summary: { action: 'change_file', status: 'succeeded' } },
      { type: 'message_delta', messageId: 'm2', text: 'Done.' },
      { type: 'title_changed', title: 'A new file' },
      { type: 'usage', used: 1200, size: 200000 },
      { type: 'message_done', messageId: 'm2' },
      { type: 'turn_end', reason: 'completed', usage },
    ])
    // 上一回合结束了，可以接着发
    session.prompt('again')
    expect((await until('turn_end')).map((e) => e.type)).toEqual([
      'message_delta',
      'message_done',
      'turn_end',
    ])
  })

  it('never delivers text after turn_end', async () => {
    const parts = Array.from({ length: 2000 }, (_, i) => `${i};`)
    const turn: Step[] = [{ do: 'message', id: 'm1', parts }]
    const { session, until } = await open({ turns: [turn] })
    session.prompt('go')
    const events = await until('turn_end')
    expect(events.map((e) => (e.type === 'message_delta' ? e.text : '')).join('')).toBe(
      parts.join(''),
    )
    expect(events.at(-2)).toEqual({ type: 'message_done', messageId: 'm1' })
    session.prompt('next')
    expect((await until('turn_end'))[0]).toMatchObject({ messageId: 'fake-reply-2' })
  })

  it('keeps events for a consumer that starts late', async () => {
    const f = await fake()
    const session = await openOn(f)
    session.prompt('go')
    await vi.waitFor(async () => {
      expect((await f.log()).map((e) => e.method)).toContain('session/prompt')
    }, slow)
    expect((await reader(session).until('turn_end'))[0]).toMatchObject({ text: 'Done.' })
    expect(() => session.events[Symbol.asyncIterator]()).toThrow()
  })

  it('refuses a second prompt while a turn runs', async () => {
    const { session } = await open({ turns: [[{ do: 'wait' }]] })
    session.prompt('go')
    expect(() => session.prompt('more')).toThrow(
      expect.objectContaining({ code: 'turn_in_progress' }),
    )
  })

  it('ends a turn as failed when the request fails', async () => {
    const { session, until } = await open({ turns: [[{ do: 'fail', message: 'boom' }]] })
    session.prompt('go')
    expect(await until('turn_end')).toEqual([
      { type: 'turn_end', reason: 'failed', message: expect.stringContaining('boom') },
    ])
  })

  it('shows what the agent reports when a turn fails, without email addresses', async () => {
    const details = `signed in as some.one+x@mail.example.co, ${'长'.repeat(600)}`
    const { session, until } = await open({
      turns: [[{ do: 'fail', message: 'quota of fake-user@example.com is used up', details }]],
    })
    session.prompt('go')
    const [end] = await until('turn_end')
    const message = end?.type === 'turn_end' ? end.message : undefined
    const start = 'Internal error: quota of … is used up: signed in as …, 长'
    expect(message?.slice(0, start.length)).toBe(start)
    expect(message).toHaveLength(500)
    expect(message).not.toContain('@')
  })

  it('shows what Codex reports when a turn fails', async () => {
    const reason = 'Cannot reach the service.\n\n'
    const { session, until } = await open({
      turns: [
        [
          { do: 'message', parts: [reason] },
          { do: 'fail', dataMessage: 'The turn failed for a@b.example.' },
        ],
      ],
    })
    session.prompt('go')
    const messageId = expect.stringMatching(/^edge-/) as string
    expect(await until('turn_end')).toEqual([
      { type: 'message_delta', messageId, text: reason },
      { type: 'message_done', messageId },
      { type: 'turn_end', reason: 'failed', message: 'Internal error: The turn failed for ….' },
    ])
  })

  it.each([
    { details: '', dataMessage: 'No quota left.', message: 'Internal error: No quota left.' },
    { details: '', message: 'Internal error' },
    { details: 'Disk full.', dataMessage: 'ignored', message: 'Internal error: Disk full.' },
  ])('skips an empty reason: $message', async ({ message, ...step }) => {
    const { session, until } = await open({ turns: [[{ do: 'fail', ...step }]] })
    session.prompt('go')
    expect(await until('turn_end')).toEqual([{ type: 'turn_end', reason: 'failed', message }])
  })

  it('shows the same when a session cannot be opened', async () => {
    const newSession = { message: 'blocked for a@b.example', details: 'ask admin@b.example.' }
    const f = await fake({ errors: { newSession } })
    await expect(openOn(f)).rejects.toMatchObject({
      code: 'internal',
      message: 'Internal error: blocked for …: ask ….',
    })
  })

  it('drops text and tool calls that arrive after their turn', async () => {
    const late: Step[] = [
      { do: 'message', id: 'late', parts: ['too late'] },
      { do: 'tool', id: 't9', kind: 'execute', titles: ['late'] },
      { do: 'title', title: 'after' },
    ]
    const { session, until } = await open({ turns: [[{ do: 'after_turn', steps: late }]] })
    session.prompt('go')
    await until('turn_end')
    expect(await until('title_changed')).toEqual([{ type: 'title_changed', title: 'after' }])
    session.prompt('again')
    expect((await until('turn_end')).map((e) => e.type)).toEqual([
      'message_delta',
      'message_done',
      'turn_end',
    ])
  })

  it('receives a 5 MiB change without losing the connection', async () => {
    const newText = '中'.repeat((5 * 1024 * 1024) / 3)
    const big = [{ path: '/work/big.txt', oldText: null, newText }]
    const { session, approval, until } = await open({
      turns: [
        [
          { do: 'tool', id: 't1', kind: 'edit', titles: ['Edit'], diffs: big },
          { do: 'permission', toolId: 't1', title: 'Edit' },
        ],
      ],
    })
    session.prompt('go')
    const request = await approval()
    expect(request.detail.diffs?.[0]?.newText === newText).toBe(true)
    session.answerApproval(request.approvalNativeId, 'yes')
    expect((await until('turn_end')).at(-1)).toMatchObject({ reason: 'completed' })
  })
})

describe('approvals', { timeout: 20_000 }, () => {
  it('sends the chosen option, and shows the command or the change', async () => {
    const { f, session, approval, until } = await open({
      turns: [
        [
          run,
          ask,
          { do: 'tool', id: 't2', kind: 'edit', titles: ['Edit a.txt'], diffs },
          { do: 'permission', toolId: 't2', title: 'Edit a.txt' },
          { do: 'permission', title: 'Allow network access' },
        ],
      ],
    })
    session.prompt('go')

    const first = await approval()
    expect(first).toEqual({
      type: 'approval_requested',
      approvalNativeId: expect.any(String),
      callKey: expect.any(String),
      toolKind: 'execute',
      title: 'ls -a',
      detail: command,
      options,
    })
    expect(() => session.answerApproval(first.approvalNativeId, 'maybe')).toThrow(
      expect.objectContaining({ code: 'invalid_request' }),
    )
    session.answerApproval(first.approvalNativeId, 'yes')
    expect(() => session.answerApproval(first.approvalNativeId, 'yes')).toThrow(
      expect.objectContaining({ code: 'approval_not_pending' }),
    )

    const second = await approval()
    expect(second).toMatchObject({ toolKind: 'edit', title: 'Edit a.txt', detail: { diffs } })
    session.answerApproval(second.approvalNativeId, 'yes-always')

    const third = await approval()
    expect(third).toMatchObject({ toolKind: 'other', title: 'Allow network access', detail: {} })
    session.answerApproval(third.approvalNativeId, 'no')

    // Codex 被拒绝后不往下做，把整个回合停下
    expect((await until('turn_end')).at(-1)).toMatchObject({ reason: 'cancelled' })
    expect(await answers(f, 3)).toEqual([selected('yes'), selected('yes-always'), selected('no')])
  })

  it('gives each request its own id, also for the same tool call', async () => {
    const { session, approval } = await open({ turns: [[run, ask, ask]] })
    session.prompt('go')
    const first = await approval()
    session.answerApproval(first.approvalNativeId, 'yes')
    const second = await approval()
    expect(second.approvalNativeId).not.toBe(first.approvalNativeId)
    expect(second.callKey).toBe(first.callKey)
  })

  it('withdraws an approval the agent takes back', async () => {
    const { f, session, approval, until } = await open({
      turns: [[run, { ...ask, withdrawOn: 'withdraw' }]],
    })
    session.prompt('go')
    const { approvalNativeId } = await approval()
    await writeFile(join(f.dir, 'withdraw'), '')
    expect(await until('turn_end')).toEqual([
      { type: 'approval_withdrawn', approvalNativeId },
      unknownCall,
      expect.objectContaining({ type: 'turn_end', reason: 'completed' }),
    ])
    expect(() => session.answerApproval(approvalNativeId, 'yes')).toThrow(
      expect.objectContaining({ code: 'approval_not_pending' }),
    )
    expect((await f.log()).map((e) => e.kind)).toContain('withdrawn')
  })

  it('withdraws what is still pending when the turn ends', async () => {
    const { f, session, approval, until } = await open({
      turns: [[run, { ...ask, noWait: true }]],
    })
    session.prompt('go')
    const { approvalNativeId } = await approval()
    expect(await until('turn_end')).toEqual([
      { type: 'approval_withdrawn', approvalNativeId },
      unknownCall,
      expect.objectContaining({ type: 'turn_end' }),
    ])
    expect(await answers(f, 1)).toEqual([{ outcome: { outcome: 'cancelled' } }])
  })
})

describe('order of requests and updates', { timeout: 20_000 }, () => {
  it('keeps text that follows a request behind it', async () => {
    const after: Step = { do: 'message', id: 'm1', parts: ['meanwhile'] }
    const { session, until } = await open({ turns: [[run, { ...ask, noWait: true }, after]] })
    session.prompt('go')
    expect((await until('turn_end')).map((e) => e.type)).toEqual([
      'activity',
      'approval_requested',
      'message_delta',
      'approval_withdrawn',
      'message_done',
      'activity',
      'turn_end',
    ])
  })
})

describe('cancelling', { timeout: 20_000 }, () => {
  it('cancels the turn and answers pending approvals as cancelled', async () => {
    const { f, session, approval, until } = await open({ turns: [[run, ask]] })
    session.prompt('go')
    const { approvalNativeId } = await approval()
    session.cancel()
    expect(await until('turn_end')).toEqual([
      { type: 'approval_withdrawn', approvalNativeId },
      unknownCall,
      { type: 'turn_end', reason: 'cancelled', usage },
    ])
    expect(await answers(f, 1)).toEqual([{ outcome: { outcome: 'cancelled' } }])
    expect((await f.log()).map((e) => e.method)).toContain('session/cancel')
  })

  it('answers a request that comes after cancelling without showing it', async () => {
    const before: Step = { do: 'message', id: 'm1', parts: ['on it'] }
    const { f, session, until } = await open({
      turns: [[run, { do: 'ignore_cancel' }, before, { do: 'gate', file: 'go' }, ask]],
    })
    session.prompt('go')
    await until('message_delta')
    session.cancel()
    await vi.waitFor(async () => {
      expect((await f.log()).map((e) => e.method)).toContain('session/cancel')
    }, slow)
    await writeFile(join(f.dir, 'go'), '')
    expect((await until('turn_end')).map((e) => e.type)).toEqual([
      'message_done',
      'activity',
      'turn_end',
    ])
    expect(await answers(f, 1)).toEqual([{ outcome: { outcome: 'cancelled' } }])
  })

  it('does nothing without a running turn', async () => {
    const { f, session, until } = await open()
    session.cancel()
    session.prompt('go')
    await until('turn_end')
    session.cancel()
    session.prompt('again')
    expect((await until('turn_end')).at(-1)).toMatchObject({ reason: 'completed' })
    expect((await f.log()).map((e) => e.method)).not.toContain('session/cancel')
  })
})

describe('losing the adapter', { timeout: 30_000 }, () => {
  it('reports the exit, ends the events and refuses further use', async () => {
    const { f, session, until, ended } = await open({
      turns: [[run, { ...ask, noWait: true }, { do: 'gate', file: 'go' }, { do: 'exit', code: 7 }]],
    })
    session.prompt('go')
    const events = await until('approval_requested')
    await writeFile(join(f.dir, 'go'), '')
    events.push(...(await until('error')))
    expect(events.map((e) => e.type)).toEqual([
      'activity',
      'approval_requested',
      'approval_withdrawn',
      'activity',
      'error',
    ])
    expect(events.at(-1)).toMatchObject({ code: 'adapter_exited', message: /code 7/ })
    expect(await ended()).toBe(true)
    expect(() => session.prompt('more')).toThrow(
      expect.objectContaining({ code: 'adapter_exited' }),
    )
    session.cancel()
    expect(await alive(await adapterPid(f))).toBe(false)
  })

  it.each([
    [{ exitCode: null, signal: 'SIGKILL' }, 'signal SIGKILL'],
    [{ exitCode: 0, signal: null }, 'code 0'],
    [{ exitCode: null, signal: null }, 'unknown'],
    [{ exitCode: null, signal: 'a secret' }, 'unknown'],
  ])('treats a CLI that is gone the same way: %j', async (how, shown) => {
    const { f, session, until, ended } = await open({
      turns: [[run, { ...ask, noWait: true }, { do: 'cli_gone', ...how }]],
      linger: 'never',
    })
    session.prompt('go')
    const events = await until('error')
    expect(events.map((e) => e.type)).toEqual([
      'activity',
      'approval_requested',
      'approval_withdrawn',
      'activity',
      'error',
    ])
    // 适配器的说明里带着 CLI 的错误输出，一个字都不要
    expect(events.at(-1)).toEqual({
      type: 'error',
      code: 'adapter_exited',
      message: `agent CLI exited (${shown})`,
    })
    // 适配器自己还想接着用，是我们结束的它
    expect(await alive(await adapterPid(f))).toBe(false)
    expect(await ended()).toBe(true)
    expect(() => session.prompt('more')).toThrow(
      expect.objectContaining({ code: 'adapter_exited' }),
    )
  })

  it('treats a message over 32 MiB as a lost adapter', async () => {
    const huge = [{ path: '/work/huge', oldText: null, newText: 'x'.repeat(33 * 1024 * 1024) }]
    const { f, session, until } = await open({
      turns: [[{ do: 'tool', id: 't1', kind: 'edit', titles: ['Edit'], diffs: huge }]],
    })
    session.prompt('go')
    expect(await until('error')).toMatchObject([{ code: 'adapter_exited' }])
    expect(await alive(await adapterPid(f))).toBe(false)
  })
})

describe('codex profile', () => {
  it.each(['./fake-cli', 'fake-cli'])(
    'keeps %s from the starting directory even when the project has one too',
    async (file) => {
      const start = await fake()
      const project = await fake()
      vi.stubEnv('PATH', '.')
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(start.dir)
      const args = ['--argument', './unchanged']
      try {
        const profile = codexProfile({ cliPath: file, adapterCommand: [file, ...args] })
        const [adapter, ...given] = profile.adapterCommand
        expect(resolve(project.dir, profile.cliPath)).toBe(start.cliPath)
        expect(resolve(project.dir, adapter!)).toBe(start.cliPath)
        expect(given).toEqual(args)
      } finally {
        cwd.mockRestore()
      }
    },
  )

  it('does not find a missing adapter in the project through a relative PATH', async () => {
    const f = await fake()
    vi.stubEnv('PATH', '.')
    const profile = codexProfile({ cliPath: f.cliPath, adapterCommand: ['fake-cli'] })
    await expect(driverOf(f, {}, profile).open({ cwd: f.dir })).rejects.toMatchObject({
      code: 'adapter_exited',
      message: expect.stringContaining('ENOENT'),
    })
  })

  it('keeps the interpreter of a script on the original PATH as well', async () => {
    const start = await fake()
    const project = await fake()
    for (const [dir, name] of [
      [start.dir, 'start'],
      [project.dir, 'project'],
    ] as const) {
      await writeFile(join(dir, 'interpreter'), `#!/bin/sh\necho ${name}\n`, { mode: 0o755 })
    }
    await writeFile(start.cliPath, '#!/usr/bin/env interpreter\n')
    vi.stubEnv('PATH', '.')
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(start.dir)
    try {
      const profile = codexProfile({ cliPath: 'fake-cli', adapterCommand: [start.cliPath] })
      const env = { PATH: process.env.PATH, ...profile.env }
      const result = await promisify(execFile)(profile.cliPath, [], { cwd: project.dir, env })
      expect(result.stdout.trim()).toBe('start')
    } finally {
      cwd.mockRestore()
    }
  })

  it('never splits the starting directory into extra PATH entries', () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/test/part:other')
    const path = () => codexProfile({ cliPath: '/bin/cli' }).env.PATH
    try {
      vi.stubEnv('PATH', ':./bin:/usr/bin:.')
      expect(path()).toBe('/usr/bin')
      vi.stubEnv('PATH', '')
      expect(path()).toBe('/dev/null')
      vi.stubEnv('PATH', undefined)
      expect(path()).toBe('/usr/bin:/bin')
    } finally {
      cwd.mockRestore()
    }
  })

  it('runs the bundled adapter with the current Node and finds codex in PATH', async () => {
    const f = await fake()
    const onPath = join(f.dir, 'codex')
    await writeFile(onPath, '#!/bin/sh\n')
    await chmod(onPath, 0o755)
    vi.stubEnv('PATH', ['/nonexistent', f.dir].join(delimiter))
    const profile = codexProfile({})
    expect(profile).toMatchObject({
      kind: 'codex',
      cliPath: onPath,
      cliPathEnv: 'CODEX_PATH',
      env: { PATH: process.env.PATH },
      toolCallEnv: 'CODEX_TOOL_CALL_ID',
      minCliVersion: '0.166.0',
      verifiedCliVersion: '0.179.0',
    })
    const [node, entry = ''] = profile.adapterCommand
    expect(node).toBe(process.execPath)
    expect(entry).toMatch(/codex-acp\/dist\/index\.js$/)
    expect(await readFile(entry, 'utf8')).toContain('CODEX_PATH')

    vi.stubEnv('PATH', '/nonexistent')
    expect(codexProfile({}).cliPath).toBe('codex')
  })
})

it('只接受当前会话的审批，独立的子会话不会进入本会话', async () => {
  const { session, until, f } = await open({
    turns: [
      [{ do: 'permission', title: 'foreign', wireAround: { sessionId: 'child' }, noWait: true }],
    ],
  })
  session.prompt('go')
  expect(await until('turn_end')).toEqual([expect.objectContaining({ type: 'turn_end' })])
  expect(await answers(f, 1)).toEqual([{ outcome: { outcome: 'cancelled' } }])
})

it('只把可信的迟到终态发给原执行实例，当前事件队列仍只有一个消费者', async () => {
  const late: Step = {
    do: 'tool',
    id: 'late',
    kind: 'execute',
    titles: ['priv'],
    wire: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'failed',
      _meta: { terminal_exit: { terminal_id: 't1', signal: null, exit_code: 7 } },
    },
  }
  const { session, until } = await open({
    turns: [[run, { do: 'after_turn', steps: [late, { do: 'title', title: 'end' }] }]],
  })
  session.prompt('go')
  const first = await until('turn_end')
  const original = first.find((e) => e.type === 'activity')!
  expect(await until('title_changed')).toMatchObject([
    {
      type: 'activity',
      first: false,
      late: true,
      callKey: original.callKey,
      executionId: original.executionId,
      summary: { status: 'failed' },
    },
    { type: 'title_changed', title: 'end' },
  ])
  expect(() => session.events[Symbol.asyncIterator]()).toThrow()
})

it('在 ACP 连接入口核对会话，独立子会话和无归属的消息不能写入，当前会话直接报告的子任务另记', async () => {
  const script = `
    require('node:readline').createInterface({input:process.stdin}).on('line',(line)=>{
      const {method,id}=JSON.parse(line)
      const send=(fields)=>console.log(JSON.stringify({jsonrpc:'2.0',...fields}))
      if(method==='session/prompt'){
        for(const [sessionId,toolCallId] of [['other','foreign'],[undefined,'missing'],['native','child']]) {
          const update={sessionUpdate:'tool_call',toolCallId,kind:'execute',status:'in_progress',rawInput:{command:'private'}}
          send({method:'session/update',params:{sessionId,update}})
        }
        for(const [sessionId,exit_code] of [['other',7],['native',0]]){
          const terminal_exit={terminal_id:'child',exit_code,signal:null}
          const update={sessionUpdate:'tool_call_update',toolCallId:'child',status:exit_code?'failed':'completed',_meta:{terminal_exit}}
          send({method:'session/update',params:{sessionId,update}})
        }
      }
      send({id,result:method==='initialize'?{protocolVersion:1,agentCapabilities:{}}:method==='session/new'?{sessionId:'native'}:{stopReason:'end_turn'}})
    })
  `
  const f = await fake()
  const session = await driverOf(f, {}, { adapterCommand: [process.execPath, '-e', script] }).open({
    cwd: f.dir,
  })
  try {
    session.prompt('go')
    const events = await reader(session).until('turn_end')
    expect(events).toMatchObject([
      { type: 'activity', ref: { itemId: 'child' }, summary: { status: 'running' } },
      {
        type: 'activity',
        ref: { itemId: 'child', state: 'pending' },
        summary: { status: 'succeeded' },
      },
      { type: 'turn_end', reason: 'completed' },
    ])
  } finally {
    await session.close()
  }
})

it('等候异步文件核实时也不能让应答之后的消息和新工具混进回合', async () => {
  let release = () => {}
  const checking = new Promise<void>((resolve) => {
    release = resolve
  })
  const check = vi.spyOn(Translator.prototype, 'targetsChecked').mockReturnValueOnce(checking)
  const late: Step[] = [
    { do: 'message', id: 'late', parts: ['old'] },
    run,
    { do: 'title', title: 'after' },
  ]
  const { session, until } = await open({ turns: [[{ do: 'after_turn', steps: late }]] })
  try {
    session.prompt('go')
    const after = await until('title_changed')
    release()
    expect(await until('turn_end')).toEqual([expect.objectContaining({ type: 'turn_end' })])
    expect(after).toEqual([{ type: 'title_changed', title: 'after' }])
  } finally {
    release()
    check.mockRestore()
  }
})
