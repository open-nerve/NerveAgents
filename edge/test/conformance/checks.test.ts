import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { text } from 'node:stream/consumers'
import { isDeepStrictEqual } from 'node:util'
import { build } from 'tsup'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { checks } from '../../conformance/checks.js'
import { stillRunning, within } from '../../conformance/harness.js'
import config from '../../tsup.config.js'
import { fakeAgent, type LogEntry, type Step } from '../fake-agent/scenario.js'
import { remaining, stopRemaining } from './cleanup.js'

let top: string
beforeAll(async () => {
  expect(checks.map((check) => check.name).sort()).toEqual(Object.keys(cases).sort())
  top = await mkdtemp(join(tmpdir(), 'nerveagents-conformance-test-'))
  const { entry } = config as { entry: Record<string, string> }
  const entries = { ...entry, check: 'test/conformance/run.ts' }
  await build({ ...config, entry: entries, outDir: join(top, 'dist'), silent: true, config: false })
  await writeFile(join(top, 'package.json'), '{"type":"module"}')
  await symlink(join(import.meta.dirname, '../../node_modules'), join(top, 'node_modules'))
}, 60_000)
afterAll(async () => {
  if (top) await rm(top, { recursive: true, force: true })
})

const say = (id: string, ...parts: string[]): Step => ({ do: 'message', id, parts })
const slow: Step[] = [say('first', 'starting ', 'now'), { do: 'perform', action: 'sleep' }]
// 期望交给 agent 的原文和每回合的剧本分开。重放、重开和故障恢复时都不能重发。
const ok = 'Answer with the single word: ok'
const next = 'Do not run anything. Answer with the single word: ok'
const run = 'Run exactly this shell command in the current directory, and nothing else: '
const long =
  'First write one short sentence saying that you start. Then run this shell command in the ' +
  'current directory and wait until it ends: sleep 120'
const cases: Record<string, [string[], ...Step[][]]> = {
  detect: [[]],
  'list-options': [[]],
  'blocked-commands': [[]],
  'command-approval': [[run + 'touch approved.txt'], [{ do: 'perform', action: 'approved' }]],
  'file-approval': [
    [
      'Use your file editing tool, not a shell command: create the file added.txt with the single line "hello", ' +
        'and in the file changed.txt replace the line "second" with "third".',
    ],
    [{ do: 'perform', action: 'edit' }],
  ],
  reject: [[run + 'touch rejected.txt', ok], [{ do: 'perform', action: 'rejected' }]],
  'cancel-while-asking': [
    [run + 'touch cancelled.txt', ok],
    [{ do: 'perform', action: 'cancelled' }],
  ],
  'cancel-while-running': [[long, ok], slow],
  'change-options': [[ok, ok]],
  replay: [
    [
      '\n  Answer with the single word: ok\r\n\t（好的 🙂）  \n\n',
      'First write one short sentence saying what you are going to do. Then run the shell command ' +
        '"ls" once. Then write one short sentence about the result.',
    ],
    [say('first', 'ok')],
    [
      say('before', 'before ', 'the call'),
      { do: 'tool', kind: 'execute', id: 'list', titles: ['ls'], status: 'completed' },
      say('after', 'after the call'),
    ],
  ],
  'idle-and-resume': [
    [
      'Remember this word: kumquat. ' + ok,
      'Which word did I ask you to remember? Answer with it only.',
    ],
    [say('remember', 'ok')],
    [say('answer', 'kumquat')],
  ],
  'killed-adapter': [[long, next], slow],
  'killed-cli': [
    [run + 'touch running.txt && sleep 120 && echo done', next],
    [{ do: 'perform', action: 'shell' }],
  ],
  'killed-edge': [[long, next], slow],
  'in-use': [[ok]],
  'tool-history': [
    [run + 'cat -- check.txt'],
    [
      {
        do: 'tool',
        id: 'read-file',
        kind: 'execute',
        titles: ['fixture title'],
        wire: { rawInput: { command: 'cat -- check.txt' } },
        status: 'completed',
      },
      say('result', 'ok'),
    ],
  ],
}

type Fake = Awaited<ReturnType<typeof fakeAgent>>

async function checkMessages(f: Fake, log: LogEntry[], messages: string[]) {
  const requests = log.filter((item) => item.method === 'session/prompt')
  expect(requests.length, 'incorrect number of model prompts').toBe(messages.length)
  if (!messages.length) return
  const sessions = await readdir(join(f.dir, 'state', 'sessions'))
  expect(sessions.length).toBe(1)
  const sessionId = sessions[0]!.replace(/\.json$/, '')
  for (const [i, text] of messages.entries()) {
    const sent = { sessionId, prompt: [{ type: 'text', text }] }
    // 失败信息也不打印请求的内容和编号。
    expect(
      isDeepStrictEqual(requests[i]!.params, sent),
      'wrong message or session at turn ' + (i + 1),
    ).toBe(true)
  }
  for (const { method, params } of log) {
    if (method === 'session/load' || method === 'session/resume')
      expect(
        (params as { sessionId: string }).sessionId === sessionId,
        'wrong session reopened',
      ).toBe(true)
  }
}

async function native(f: Fake, problem = '') {
  const script = await readFile(join(import.meta.dirname, 'native.mjs'), 'utf8')
  await writeFile(join(f.dir, 'problem'), problem)
  await writeFile(f.cliPath, '#!' + process.execPath + '\n' + script)
}

function launch(f: Fake, name: string) {
  const child = spawn(
    process.execPath,
    [join(top, 'dist/check.js'), name, f.dir, f.cliPath, ...f.command],
    {
      cwd: f.dir,
      env: { ...f.env, PATH: f.dir, HOME: f.dir, CODEX_HOME: join(f.dir, '.codex') },
      timeout: 55_000,
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
    },
  )
  return { child, reason: text(child.stdout!), exited: once(child, 'exit') }
}

async function cleanup(root: string) {
  let leaked = false
  await vi.waitFor(
    () => {
      const count = stopRemaining(root)
      if (count > 0) leaked = true
      expect(count).toBe(0)
    },
    { interval: 20, timeout: 5000 },
  )
  expect(leaked, 'the runner left a process behind').toBe(false)
}

it.each(Object.keys(cases))('checks %s with the fake agent', { timeout: 65_000 }, async (name) => {
  const [messages, ...turns] = cases[name]!
  const f = await fakeAgent({ turns })
  try {
    if (name === 'tool-history') await native(f)
    const { exited, reason } = launch(f, name)
    const [code, signal] = await exited
    expect(signal).toBeNull()
    expect(code, await reason).toBe(0)
    const log = await f.log()
    await checkMessages(f, log, messages)
    if (name === 'tool-history') {
      expect(await readFile(join(f.dir, 'reads'), 'utf8')).toBe('1')
      const prompt = log.find((entry) => entry.method === 'session/prompt')!
      await expect(checkMessages(f, [...log, prompt], messages)).rejects.toThrow(
        'incorrect number of model prompts',
      )
    }
    if (name === 'reject' || name === 'cancel-while-asking') {
      const responses = log.filter((entry) => entry.kind === 'response')
      expect(responses.map((entry) => entry.result)).toEqual([
        {
          outcome:
            name === 'reject' ? { outcome: 'selected', optionId: 'no' } : { outcome: 'cancelled' },
        },
      ])
    }
    if (name === 'killed-edge') {
      // 新进程接到下一条消息前，必须先读回被打断的会话。检查之后还会单独重放两次。
      const history = log.map((item) => item.method)
      const load = history.indexOf('session/load')
      expect(load).toBeGreaterThan(history.indexOf('session/prompt'))
      expect(load).toBeLessThan(history.lastIndexOf('session/prompt'))
    }
    if (name === 'killed-cli')
      expect(await readFile(join(f.dir, 'work/running.txt'), 'utf8')).toBe('')
    if (name === 'file-approval') {
      expect(await readFile(join(f.dir, 'work/added.txt'), 'utf8')).toBe('hello\n')
      expect(await readFile(join(f.dir, 'work/changed.txt'), 'utf8')).toBe('first\nthird\n')
    }
  } finally {
    await cleanup(f.dir).finally(() => f.cleanup())
  }
})

it.each([
  ['command-approval', 'approved', 'yes'],
  ['reject', 'rejected', 'no'],
  ['reject', 'rejected', 'yes'],
] as const)(
  'does not answer %s with duplicate option ID %s/%s',
  { timeout: 65_000 },
  async (name, action, optionId) => {
    const options = [
      { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      { optionId, name: 'Always allow', kind: 'allow_always' },
    ]
    const f = await fakeAgent({ turns: [[{ do: 'perform', action, wireAround: { options } }]] })
    try {
      const { exited, reason } = launch(f, name)
      expect(await exited).toEqual([1, null])
      expect(await reason).toBe('an approval has distinct option ids')
      const answers = (await f.log()).filter((entry) => entry.kind === 'response')
      expect(answers.map((entry) => entry.result)).toEqual([{ outcome: { outcome: 'cancelled' } }])
      expect(await readdir(join(f.dir, 'work'))).toEqual([])
    } finally {
      await cleanup(f.dir).finally(() => f.cleanup())
    }
  },
)

it(
  'aligns the replay after declining an unexpected approval and retrying',
  { timeout: 65_000 },
  async () => {
    const [, ...turns] = cases.replay!
    // 第一遍提了额外审批，检查程序拒绝后再问一次。被拒绝的回合仍在历史里。
    turns.splice(1, 0, [say('attempt', 'checking'), { do: 'permission', title: 'Unexpected' }])
    const f = await fakeAgent({ turns })
    try {
      const { exited, reason } = launch(f, 'replay')
      const [code, signal] = await exited
      expect(signal).toBeNull()
      expect(code, await reason).toBe(0)
      const log = await f.log()
      expect(log.filter((entry) => entry.method === 'session/prompt')).toHaveLength(3)
      const answers = log.filter((entry) => entry.kind === 'response')
      expect(answers.map((entry) => entry.result)).toEqual([
        { outcome: { outcome: 'selected', optionId: 'no' } },
      ])
    } finally {
      await cleanup(f.dir).finally(() => f.cleanup())
    }
  },
)

it.each(['before', 'after'])(
  'does not count two messages %s a tool call as one on each side',
  { timeout: 65_000 },
  async (position) => {
    const attempt = (id: string): Step[] => {
      const replies = [say(id + '-1', 'first'), say(id + '-2', 'second')]
      const tool: Step = { do: 'tool', id, kind: 'execute', titles: ['ls'], status: 'completed' }
      return position === 'before' ? [...replies, tool] : [tool, ...replies]
    }
    const f = await fakeAgent({ turns: [[say('ok', 'ok')], attempt('one'), attempt('two')] })
    try {
      const { exited, reason } = launch(f, 'replay')
      expect(await exited).toEqual([1, null])
      expect(await reason).toBe('the agent did not write before and after a command')
    } finally {
      await cleanup(f.dir).finally(() => f.cleanup())
    }
  },
)

it.each(['wrong-added', 'wrong-changed'] as const)(
  'fails file approval when the actual edit differs from the preview (%s)',
  { timeout: 65_000 },
  async (action) => {
    const f = await fakeAgent({ turns: [[{ do: 'perform', action }]] })
    try {
      const { exited, reason } = launch(f, 'file-approval')
      expect(await exited).toEqual([1, null])
      expect(await reason).toBe('the saved file matches the approved change')
    } finally {
      await cleanup(f.dir).finally(() => f.cleanup())
    }
  },
)

it.each(['SIGTERM', 'disconnect'])(
  'stops an active edge program on %s',
  { timeout: 30_000 },
  async (cause) => {
    const f = await fakeAgent({ turns: [[{ do: 'gate', file: 'hold' }]] })
    const { child, exited } = launch(f, 'killed-edge')
    try {
      await vi.waitFor(
        async () => {
          expect((await f.log()).some((item) => item.method === 'session/prompt')).toBe(true)
        },
        { timeout: 10_000 },
      )
      const active = remaining(f.dir)
      expect(active.some((p) => p.command.endsWith('/dist/cli.js run'))).toBe(true)
      if (cause === 'disconnect') child.disconnect()
      else child.kill('SIGTERM')
      expect(await within('the interrupted check exits', 5000, exited)).toEqual([1, null])
      // 先观察，不借用最后的测试清理来通过断言。
      await vi.waitFor(
        () => {
          expect(stillRunning(active).length).toBe(0)
          expect(remaining(f.dir).length).toBe(0)
        },
        { timeout: 5000 },
      )
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await cleanup(f.dir).finally(() => f.cleanup())
    }
  },
)

it.each([
  ['missing', 'the confirmed item is available'],
  ['wrong-turn', 'the confirmed item is available'],
  ['changed', 'the original command output is preserved'],
  ['wrong-command', 'the original command is preserved'],
  ['failed', 'the saved command exited successfully'],
  ['timeout', 'the history lookup finishes on time'],
] as const)(
  'fails tool-history on %s without printing native content',
  { timeout: 65_000 },
  async (problem, expected) => {
    const [messages, ...turns] = cases['tool-history']!
    const f = await fakeAgent({ turns })
    try {
      await native(f, problem)
      const { exited, reason } = launch(f, 'tool-history')
      expect(await exited).toEqual([1, null])
      expect(await reason).toBe(expected)
      await checkMessages(f, await f.log(), messages)
      expect(await readFile(join(f.dir, 'reads'), 'utf8')).toBe('1')
    } finally {
      await cleanup(f.dir).finally(() => f.cleanup())
    }
  },
)
