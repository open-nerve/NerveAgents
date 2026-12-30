import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ApprovalDetail } from '@nerveagents/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Diff, Step } from '../fake-agent/scenario.js'
import { cleanup, slow, start, type Started } from './helpers.js'

afterEach(cleanup)

const command = { command: 'git push', cwd: '/work' }
const push: Step = { do: 'tool', id: 'c1', kind: 'execute', titles: ['Push'], command }
const ask: Step = { do: 'permission', toolId: 'c1', title: 'Push?', withCommand: true }
const done: Step = { do: 'message', id: 'm1', parts: ['Done.'] }
const notPending = { code: 'approval_not_pending' }

/** agent 收到的回答 */
const answers = async (s: Started) =>
  (await s.f.log())
    .filter((e) => e.method === 'session/request_permission' && e.kind === 'response')
    .map((e) => (e.result as { outcome: unknown }).outcome)

/** agent 取消时不等回答就结束回合，所以回答可能比回合的结束晚到 */
const expectCancelled = (s: Started) =>
  vi.waitFor(async () => expect(await answers(s)).toEqual([{ outcome: 'cancelled' }]), slow)

async function asked(s: Started) {
  await s.prompt()
  return (await s.recorded('approval_requested')).body
}

describe('an approval', { timeout: 30_000 }, () => {
  it.each([
    { optionId: 'yes', after: ['agent_message', 'turn_end'], reason: 'completed' },
    // Codex 被拒绝后把整个回合停下
    { optionId: 'no', after: ['turn_end'], reason: 'cancelled' },
  ])('is answered with $optionId', async ({ optionId, after, reason }) => {
    const s = await start({ turns: [[push, ask, done]] })
    const body = await asked(s)
    expect(body).toEqual({
      approvalId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      toolKind: 'execute',
      title: 'Push?',
      detail: command,
      options: [
        { optionId: 'yes', kind: 'allow_once', label: 'Allow once' },
        { optionId: 'yes-always', kind: 'allow_always', label: 'Always allow' },
        { optionId: 'no', kind: 'reject_once', label: 'Reject' },
      ],
    })
    const { approvalId } = body
    expect(s.marks.all()).toMatchObject([{ pendingApprovals: [approvalId] }])
    await s.manager.answerApproval('s1', approvalId, optionId)
    const [requested, resolved, ...rest] = await s.ended()
    expect(requested).toMatchObject({ kind: 'approval_requested' })
    expect(resolved).toEqual({
      kind: 'approval_resolved',
      body: { approvalId, outcome: 'answered', optionId },
    })
    expect(rest.map((record) => record.kind)).toEqual(after)
    expect(rest.at(-1)!.body).toMatchObject({ reason })
    expect(await answers(s)).toEqual([{ outcome: 'selected', optionId }])
    // 已经处理过的
    await expect(s.manager.answerApproval('s1', approvalId, 'yes')).rejects.toMatchObject(
      notPending,
    )
    await s.expectWorks()
  })

  it('expires when the turn is cancelled', async () => {
    const s = await start({ turns: [[push, ask, done]] })
    const { approvalId } = await asked(s)
    await s.manager.cancel('s1', 't1')
    // 取消已经发出，回答来晚了：由驱动说了算
    await expect(s.manager.answerApproval('s1', approvalId, 'yes')).rejects.toMatchObject(
      notPending,
    )
    // 再取消一次什么也不做
    await s.manager.cancel('s1', 't1')
    expect(await s.ended()).toMatchObject([
      { kind: 'approval_requested' },
      { kind: 'approval_resolved', body: { approvalId, outcome: 'expired' } },
      { kind: 'turn_end', body: { reason: 'cancelled' } },
    ])
    await expectCancelled(s)
    const cancels = (await s.f.log()).filter((e) => e.method === 'session/cancel')
    expect(cancels).toHaveLength(1)
    await s.expectWorks()
  })

  it('stays answered when the turn is cancelled right after', async () => {
    const s = await start({ turns: [[push, ask, { do: 'wait' }]] })
    const { approvalId } = await asked(s)
    await Promise.all([
      s.manager.answerApproval('s1', approvalId, 'yes'),
      s.manager.cancel('s1', 't1'),
    ])
    expect(await s.ended()).toMatchObject([
      { kind: 'approval_requested' },
      { kind: 'approval_resolved', body: { outcome: 'answered', optionId: 'yes' } },
      { kind: 'turn_end', body: { reason: 'cancelled' } },
    ])
    expect(await answers(s)).toEqual([{ outcome: 'selected', optionId: 'yes' }])
    await s.expectWorks()
  })

  it('stays pending after an answer that is not possible', async () => {
    const s = await start({ turns: [[push, ask]] })
    const { approvalId } = await asked(s)
    const answer = (id: string, optionId: string, sessionId = 's1') =>
      s.manager.answerApproval(sessionId, id, optionId)
    await expect(answer(approvalId, 'maybe')).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(answer('unknown', 'yes')).rejects.toMatchObject(notPending)
    await expect(answer(approvalId, 'yes', 's2')).rejects.toMatchObject(notPending)
    expect(s.records().map((r) => r.kind)).toEqual(['approval_requested'])
    await answer(approvalId, 'yes')
    expect((await s.ended()).at(-1)!.body).toMatchObject({ reason: 'completed' })
    await s.expectWorks()
  })

  it('expires when the agent takes it back, and the turn goes on', async () => {
    const s = await start({ turns: [[push, { ...ask, withdrawOn: 'back' }, done]] })
    const { approvalId } = await asked(s)
    await writeFile(join(s.f.dir, 'back'), '')
    expect(await s.ended()).toMatchObject([
      { kind: 'approval_requested' },
      { kind: 'approval_resolved', body: { approvalId, outcome: 'expired' } },
      { kind: 'agent_message' },
      { kind: 'turn_end', body: { reason: 'completed' } },
    ])
    await expect(s.manager.answerApproval('s1', approvalId, 'yes')).rejects.toMatchObject(
      notPending,
    )
    await s.expectWorks()
  })

  it('has its own id every time, and leaves the mark once it is resolved', async () => {
    const wait: Step = { do: 'wait' }
    const s = await start({ turns: [[push, { ...ask, noWait: true }, ask, wait]] })
    await s.prompt()
    const ids = await vi.waitFor(() => {
      const found = s.records().flatMap((r) => (r.kind === 'approval_requested' ? [r.body] : []))
      expect(found).toHaveLength(2)
      return found.map((body) => body.approvalId)
    }, slow)
    expect(new Set(ids).size).toBe(2)
    expect(s.marks.all()).toMatchObject([{ pendingApprovals: ids }])
    await s.manager.answerApproval('s1', ids[1]!, 'yes')
    await vi.waitFor(
      () => expect(s.marks.all()).toMatchObject([{ pendingApprovals: [ids[0]] }]),
      slow,
    )
    await s.manager.cancel('s1', 't1')
    const resolved = (await s.ended()).filter((r) => r.kind === 'approval_resolved')
    expect(resolved.map((r) => r.body)).toEqual([
      { approvalId: ids[1], outcome: 'answered', optionId: 'yes' },
      { approvalId: ids[0], outcome: 'expired' },
    ])
  })

  it('is cut when it changes more than 1,000 files', async () => {
    const diffs: Diff[] = Array.from({ length: 1001 }, (_, i) => ({
      path: `/work/${i}`,
      oldText: i % 2 ? 'old' : null,
      newText: 'new',
    }))
    const edit: Step = { do: 'tool', id: 'c1', kind: 'edit', titles: ['Edit'], diffs }
    const s = await start({
      turns: [[edit, { do: 'permission', toolId: 'c1', title: 'Edit files' }]],
    })
    const { approvalId, detail } = await asked(s)
    expect(detail).toEqual({
      diffs: diffs.slice(0, 1000),
      paths: ['/work/1000'],
      truncated: true,
    })
    await s.manager.answerApproval('s1', approvalId, 'yes')
    await s.ended()
    await s.expectWorks()
  })
})

// 每一种都照 codex-acp 2.18.0 真正发出来的样子写：用它自己的代码生成，再抄到这里
describe('an approval shows everything it grants', { timeout: 30_000 }, () => {
  const wrapped = (text: string) => ({ command: `/bin/bash -lc '${text}'`, cwd: '/work' })
  const running = (text: string, wire = {}): Step => ({
    ...{ do: 'tool', id: 'c1', kind: 'execute', titles: [text], command: wrapped(text) },
    wire: { content: [{ type: 'terminal', terminalId: 'c1' }], ...wire },
  })
  const request = (
    title: string | undefined,
    wire: object,
    toolId?: string,
    around = {},
  ): Step => ({
    ...{ do: 'permission', wire: { kind: 'execute', ...wire }, wireAround: around },
    ...(title !== undefined && { title }),
    ...(toolId !== undefined && { toolId }),
  })
  const text = (value: string) => ({ type: 'content', content: { type: 'text', text: value } })
  const json = (value: unknown) => JSON.stringify(value, null, 2)
  const locations = (...paths: string[]) => paths.map((path) => ({ path }))

  const url = 'https://registry.example.com'
  const permissions = {
    network: { enabled: true },
    fileSystem: {
      read: ['/data/in'],
      write: ['/data/out'],
      entries: [
        { access: 'write', path: { type: 'path', path: '/data/more' } },
        { access: 'read', path: { type: 'glob_pattern', pattern: '/logs/**' } },
        { access: 'write', path: { type: 'special', value: { kind: 'tmpdir' } } },
      ],
    },
  }
  const granted = {
    paths: ['/data/in', '/data/out', '/data/more'],
    notes: [
      'Enable network access\nread filesystem pattern /logs/**\n' +
        'write Codex filesystem scope {"kind":"tmpdir"}',
    ],
  }
  const grantedOnWire = {
    locations: locations(...granted.paths),
    content: granted.notes.map(text),
  }
  const onlyPath = { network: null, fileSystem: { read: null, write: ['/data/out'] } }
  const tool = { server: 'files', tool: 'write', arguments: { path: '/etc/x', text: 'hi' } }
  const question = 'Allow the files MCP server to run tool "write"?'
  const form = {
    serverName: 'files',
    description: question,
    schema: { type: 'object', properties: {} },
  }
  const link = { serverName: 'files', description: 'Sign in', url: 'https://files.example.com/a' }
  const plan = { plan: '1. first\n2. second' }
  const diff = (path: string, oldText: string | null, newText: string): Diff => ({
    ...{ path, oldText, newText },
  })
  const shown: Diff[] = [
    diff('/work/new.txt', 'a\n', 'b\n'),
    diff('/work/moved.txt', '', ''),
    { ...diff('/work/gone.txt', 'bye\n', ''), kind: 'delete' },
    { ...diff('/work/empty.txt', '', ''), kind: 'delete' },
    diff('/work/two.txt', 'a\n', 'b\n'),
    diff('/work/two.txt', 'c\n', 'd\n'),
  ]
  const touched = locations(
    ...['/work/old.txt', '/work/new.txt', '/work/same.txt', '/work/moved.txt'],
    ...['/work/huge.txt', '/work/broken.txt', '/work/gone.txt', '/work/empty.txt'],
    '/work/two.txt',
  )
  const image = {
    type: 'content',
    content: { type: 'image', data: 'AAAA', mimeType: 'image/png' },
  }
  const noNewText = { type: 'diff', path: '/work/a.txt', oldText: 'a' }
  const marked = { ...noNewText, _meta: { kind: 'update' } }

  const cases: [string, Step[], ApprovalDetail][] = [
    [
      'nothing but a command',
      [running('make'), request('make', { rawInput: wrapped('make') }, 'c1')],
      wrapped('make'),
    ],
    [
      'a command that reads a file',
      [
        running('cat /etc/x', { locations: locations('/etc/x') }),
        request(
          "Read file '/etc/x'",
          { rawInput: wrapped('cat /etc/x'), locations: locations('/etc/x') },
          'c1',
        ),
      ],
      { ...wrapped('cat /etc/x'), paths: ['/etc/x'] },
    ],
    [
      'a command that wants a host',
      [
        running('npm i'),
        request(
          'https network access to registry.example.com',
          {
            rawInput: { ...wrapped('npm i'), url },
            content: [text('https access to registry.example.com')],
          },
          'c1',
        ),
      ],
      {
        ...wrapped('npm i'),
        notes: ['https access to registry.example.com'],
        otherInput: json({ url }),
      },
    ],
    [
      'a host only, not over http',
      [
        running('npm i'),
        request(
          'socks5Tcp network access to example.com',
          { content: [text('socks5Tcp access to example.com')] },
          'c1',
        ),
      ],
      { ...wrapped('npm i'), notes: ['socks5Tcp access to example.com'] },
    ],
    [
      'a command with extra permissions',
      [
        running('make'),
        request(
          'make',
          {
            rawInput: { ...wrapped('make'), additionalPermissions: permissions },
            ...grantedOnWire,
          },
          'c1',
        ),
      ],
      {
        ...wrapped('make'),
        ...granted,
        otherInput: json({ additionalPermissions: permissions }),
      },
    ],
    [
      'permissions of the sandbox',
      [
        request('Additional sandbox permissions', {
          ...{ name: 'request_permissions', kind: 'other', ...grantedOnWire },
          rawInput: { permissions, cwd: '/work', environmentId: null },
        }),
      ],
      { cwd: '/work', ...granted, otherInput: json({ permissions, environmentId: null }) },
    ],
    [
      'permissions of the sandbox for one path, without any text',
      [
        request('Additional sandbox permissions', {
          ...{ name: 'request_permissions', kind: 'other', locations: locations('/data/out') },
          rawInput: { permissions: onlyPath, cwd: '/work', environmentId: null },
        }),
      ],
      {
        cwd: '/work',
        paths: ['/data/out'],
        otherInput: json({ permissions: onlyPath, environmentId: null }),
      },
    ],
    [
      // 请求里只有工具调用的编号，工具和参数都在前面的 tool_call 里
      'a tool of an MCP server',
      [
        {
          ...{ do: 'tool', id: 'c1', kind: 'execute', titles: ['files: write'] },
          wire: { rawInput: tool },
        },
        request(undefined, {}, 'c1'),
      ],
      { otherInput: json(tool) },
    ],
    [
      // 同时有几个的时候，适配器分不清是哪一个
      'a tool of an MCP server that the adapter cannot tell',
      [request('MCP tool call approval', { rawInput: form, content: [text(question)] })],
      { notes: [question], otherInput: json(form) },
    ],
    [
      'a link of an MCP server',
      [
        request('MCP server requests to open a URL', {
          ...{ kind: 'fetch', rawInput: link, content: [text('Sign in')] },
        }),
      ],
      { notes: ['Sign in'], otherInput: json(link) },
    ],
    [
      'a plan',
      [request('Implement this plan?', { kind: 'switch_mode', rawInput: plan })],
      { otherInput: json(plan) },
    ],
    [
      // 改名的旧路径、太大的和解析不了的改动，都只在 locations 里
      'files, some of them without their change',
      [
        {
          ...{ do: 'tool', id: 'c1', kind: 'edit', titles: ['Editing files'], diffs: shown },
          wire: { locations: touched },
        },
        request('Edit files', { kind: 'edit', locations: touched }, 'c1'),
      ],
      {
        // 删除要看得出是删除，不是清空；删空文件的话两边都是空的
        diffs: shown.map(({ kind, ...rest }) => ({ ...rest, ...(kind && { deleted: true }) })),
        paths: ['/work/old.txt', '/work/same.txt', '/work/huge.txt', '/work/broken.txt'],
      },
    ],
    [
      // 清理后前后内容看起来完全相同，仍要让人知道有内容没有显示。
      'a file change that disappears when stored',
      [
        {
          do: 'tool',
          id: 'c1',
          kind: 'edit',
          titles: ['Editing files'],
          diffs: [diff('/work/a', 'xy', 'x\0y')],
        },
        request('Edit files', { kind: 'edit' }, 'c1'),
      ],
      { diffs: [diff('/work/a', 'xy', 'xy')], truncated: true },
    ],
    [
      'what a later adapter may send',
      [
        running('make'),
        request(
          'make',
          {
            rawInput: { command: ['make'], cwd: 7, sudo: true },
            content: [text('first'), image, marked, { type: 'hologram' }, text('last')],
            grants: ['root'],
          },
          'c1',
          { scope: 'everything', _meta: { version: 1 } },
        ),
      ],
      {
        ...wrapped('make'),
        notes: [
          ...['first', json(image), json(noNewText), json({ type: 'hologram' }), 'last'],
          ...[json({ grants: ['root'] }), json({ scope: 'everything' })],
        ],
        otherInput: json({ command: ['make'], cwd: 7, sudo: true }),
      },
    ],
  ]

  it('a command so long that it is cut, with everything that comes with it', async () => {
    const long = `echo ${'x'.repeat(1024 * 1024 - 1000)}`
    const rawInput = { ...wrapped(long), additionalPermissions: permissions }
    const s = await start({
      turns: [[running('echo'), request(long, { rawInput, ...grantedOnWire }, 'c1')]],
    })
    // 标题就是命令，只留 64 KiB，剩下的都给命令
    const { title, detail } = await asked(s)
    expect(title).toMatch(/^echo x+$/)
    expect(detail.command!.length).toBeGreaterThan(900_000)
    expect(detail).toEqual({
      ...{ command: expect.any(String) as string, cwd: '/work', ...granted },
      ...{ otherInput: json({ additionalPermissions: permissions }), truncated: true },
    })
  })

  it('a permission behind a very long one', async () => {
    const fileSystem = { read: [`/${'x'.repeat(66_000)}`], write: ['/home/u/.ssh'] }
    const rawInput = { ...wrapped('make'), additionalPermissions: { fileSystem } }
    const places = locations(...fileSystem.read, ...fileSystem.write)
    const s = await start({
      turns: [[running('make'), request('make', { rawInput, locations: places }, 'c1')]],
    })
    const { detail } = await asked(s)
    expect(detail).toMatchObject({ ...wrapped('make'), paths: ['/home/u/.ssh'], truncated: true })
    expect(JSON.parse(detail.otherInput!)).toEqual({
      additionalPermissions: {
        fileSystem: {
          read: [expect.stringMatching(/^\/x{1000,}…$/)],
          write: ['/home/u/.ssh'],
        },
      },
    })
  })

  it('the address of a link behind a very long description', async () => {
    const description = '\n'.repeat(40_000)
    const rawInput = { serverName: 'files', description, url: link.url }
    const ask = request('MCP server requests to open a URL', {
      ...{ kind: 'fetch', rawInput, content: [text(description)] },
    })
    const s = await start({ turns: [[ask]] })
    const { detail } = await asked(s)
    expect(detail.truncated).toBe(true)
    expect(JSON.parse(detail.otherInput!)).toEqual({
      serverName: 'files',
      description: expect.stringMatching(/^\n{1000,}…$/) as string,
      url: link.url,
    })
  })

  it('or ends the turn when it cannot be written as text', async () => {
    const ask = request('deep', { rawInput: { deep: '$nest:20000' } })
    const s = await start({ turns: [[ask, { do: 'wait' }]] })
    await s.prompt()
    expect(await s.ended()).toMatchObject([
      { kind: 'notice', body: { code: 'internal' } },
      { kind: 'turn_end', body: { reason: 'cancelled' } },
    ])
    await expectCancelled(s)
    await s.expectWorks()
  })

  const withOptions = (options: object[]) => request('Which?', {}, undefined, { options })
  const option = (optionId: string, name = 'Allow') => ({ optionId, name, kind: 'allow_once' })
  it.each<[string, Step]>([
    ['an oversized option id', withOptions([option('x'.repeat(1024 * 1024))])],
    ['too many items', withOptions(Array.from({ length: 10_000 }, (_, i) => option(String(i))))],
    [
      'too many long labels',
      withOptions(Array.from({ length: 600 }, (_, i) => option(String(i), 'x'.repeat(4096)))),
    ],
    [
      'an empty path after cleaning',
      request('Edit', { content: [{ type: 'diff', path: '\0', oldText: 'x', newText: 'y' }] }),
    ],
    [
      'a duplicate id hidden by an unknown option kind',
      withOptions([option('yes'), { ...option('yes'), kind: 'ask_later' }]),
    ],
  ])('stops before recording an approval with %s', async (_, ask) => {
    const s = await start({ turns: [[ask, { do: 'wait' }]] })
    const mark = vi.spyOn(s.marks, 'addApproval')
    await s.prompt()
    await vi.waitFor(() => expect(s.spool.pending('s1').length).toBeGreaterThan(0), slow)
    // 不能留下没有请求的标记，重启时会给它补一条过期记录。
    expect(mark).not.toHaveBeenCalled()
    expect(await s.ended()).toMatchObject([
      { kind: 'notice', body: { code: 'internal' } },
      { kind: 'turn_end', body: { reason: 'cancelled' } },
    ])
    await expectCancelled(s)
    await s.expectWorks()
  })

  it.each(cases)('%s', async (_, turn, detail) => {
    const s = await start({ turns: [turn] })
    expect((await asked(s)).detail).toEqual(detail)
  })
})

it.each(['waiting', 'answered', 'closing'])(
  '中心明确拒收原卡，在 %s 时只取消仍持有这张卡的实例',
  async (state) => {
    const s = await start({ turns: [[push, ask, done]] })
    const { approvalId } = await asked(s)
    const reject = () => s.manager.rejectApproval('s1', 't1', approvalId)
    s.manager.rejectApproval('s1', 't1', 'unknown')
    s.manager.rejectApproval('s2', 't1', approvalId)
    s.manager.rejectApproval('s1', 'other', approvalId)
    if (state === 'answered') await s.manager.answerApproval('s1', approvalId, 'yes')
    if (state === 'closing') await s.manager.cancel('s1', 't1')
    reject()
    reject()
    const events = await s.ended()
    reject()
    expect(events.filter((e) => e.kind === 'turn_end')).toHaveLength(1)
    expect(events.filter((e) => e.kind === 'approval_resolved')).toMatchObject([
      { body: { approvalId, outcome: state === 'answered' ? 'answered' : 'expired' } },
    ])
    expect((await s.f.log()).filter((e) => e.method === 'session/cancel')).toHaveLength(
      state === 'answered' ? 0 : 1,
    )
  },
  20_000,
)
