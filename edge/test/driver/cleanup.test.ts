import { chmod, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAcpDriver } from '../../src/driver/acp/acp-driver.js'
import { startAdapter, type AdapterProcess } from '../../src/driver/acp/adapter-process.js'
import type { DriverSession } from '../../src/driver/types.js'
import type { Step } from '../fake-agent/scenario.js'
import { alive, cleanup, fake, groupMembers, open, profileOf, slow, type Fake } from './helpers.js'

const adapters: AdapterProcess[] = []

afterEach(async () => {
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
      turns: [[orphan, run, { ...ask, noWait: true }, { do: 'exit', code: 3 }]],
    })
    session.prompt('go')
    const events = await until('error')
    const group = await adapterPid(f)
    // 收到 error 的这一刻就看，不等
    expect(groupMembers(group)).toEqual([])
    expect(await alive(await orphanPid(f))).toBe(false)
    expect(events.map((e) => e.type).slice(-2)).toEqual(['approval_withdrawn', 'error'])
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

  it('gives error before the events end, also when closed meanwhile', async () => {
    const { session, until, ended } = await open({
      turns: [[orphan, run, { do: 'exit', code: 3 }]],
    })
    session.prompt('go')
    await until('activity')
    // 驱动已经知道适配器没了，子进程不理 SIGTERM，清理还在进行
    await vi.waitFor(() => expect(() => session.prompt('x')).toThrow(/gone/), slow)
    await session.close()
    await until('error')
    expect(await ended()).toBe(true)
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
    const session: DriverSession = await createAcpDriver(profileOf(f)).open({ cwd: f.dir })
    try {
      const events = session.events[Symbol.asyncIterator]()
      session.prompt('go')
      const seen: string[] = []
      while (seen.at(-1) !== 'turn_end') seen.push((await events.next()).value!.type)
      expect(seen).toEqual(['activity', 'approval_requested', 'approval_withdrawn', 'turn_end'])
    } finally {
      await session.close()
    }
  })
})

describe('an adapter that does not answer', { timeout: 30_000 }, () => {
  it.each(['open', 'reopen', 'listOptions'] as const)('is given up on: %s', async (call) => {
    const f = await fake({ startup: 'hang' })
    const driver = createAcpDriver(profileOf(f), { responseTimeoutMs: 3000 })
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
})

describe('the adapter process', { timeout: 30_000 }, () => {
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
