import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openCommandStore, type StoredResult } from '../../src/store/commands.js'
import * as files from '../../src/store/files.js'
import { inspectActive } from '../../src/store/legacy.js'
import {
  breakDir,
  ioError,
  cleanup,
  expectSyncOrder,
  fillDiskMidWrite,
  modes,
  tempDir,
} from './helpers.js'

afterEach(cleanup)

const done: StoredResult = { ok: true, result: { nativeSessionId: 'n1' } }
const failed: StoredResult = { ok: false, error: { code: 'turn_in_progress', message: 'busy' } }

describe('the command store', () => {
  it('goes from unknown to running to done, and is forgotten once acknowledged', async () => {
    const dir = await tempDir()
    const store = await openCommandStore(dir)
    expect(store.get('c1')).toBeUndefined()
    await store.begin('c1', 't1')
    expect(store.get('c1')).toEqual({ state: 'running' })
    expect(store.unacked()).toEqual([])
    expect(store.interrupted()).toEqual([])
    await store.finish('c1', done)
    expect(store.get('c1')).toEqual({ state: 'done', result: done })
    expect(store.unacked()).toEqual([{ commandId: 'c1', result: done }])
    expect(await modes(dir)).toEqual({ '.': 0o700, 'c1.json': 0o600 })
    await store.ack('c1')
    await store.ack('nobody')
    expect(store.get('c1')).toBeUndefined()
    expect(await readdir(dir)).toEqual([])
  })

  it('lists after a restart what was still running and what is not acknowledged', async () => {
    const dir = await tempDir()
    const first = await openCommandStore(dir)
    await first.begin('c1', 't1')
    await first.begin('c2')
    await first.begin('c3', 't3')
    await first.finish('c3', failed)

    const second = await openCommandStore(dir)
    expect(second.damaged).toEqual([])
    expect(second.get('c1')).toEqual({ state: 'running' })
    expect(second.interrupted().sort((a, b) => a.commandId.localeCompare(b.commandId))).toEqual([
      { commandId: 'c1', turnId: 't1' },
      { commandId: 'c2' },
    ])
    expect(second.unacked()).toEqual([{ commandId: 'c3', result: failed }])
    await second.finish('c1', done)
    expect(second.interrupted()).toEqual([{ commandId: 'c2' }])
  })

  it('does not turn a finished command back into a running one', async () => {
    const store = await openCommandStore(await tempDir())
    await store.finish('c1', done)
    await store.begin('c1')
    expect(store.get('c1')).toEqual({ state: 'done', result: done })
  })

  it('keeps the order of option changes through failed writes, retries and restarts until ack', async () => {
    const dir = await tempDir()
    const first = await openCommandStore(dir)
    const changed = { ok: true, result: { options: { model: null, effort: null, mode: null } } }
    await first.begin('c2')
    first.noteOptionChange('c2')
    await fillDiskMidWrite()
    await expect(first.finish('c2', changed)).rejects.toMatchObject({ code: 'storage_error' })
    first.noteOptionChange('c1')
    await first.finish('c1', changed)
    await first.finish('c2', changed)
    const again = await openCommandStore(dir)
    expect(again.optionOrder.get('c2')).toBeLessThan(again.optionOrder.get('c1')!)
    again.noteOptionChange('c3')
    expect(again.optionOrder.get('c3')).toBeGreaterThan(again.optionOrder.get('c1')!)
    await again.ack('c1')
    await again.ack('c3', true)
    expect([...again.optionOrder.keys()]).toEqual(['c2'])
    expect(again.get('c2')).toEqual({ state: 'done', result: changed })
  })

  it('says once that a command is new, also when asked twice at the same time', async () => {
    const dir = await tempDir()
    const store = await openCommandStore(dir)
    expect(await Promise.all([store.begin('c1'), store.begin('c1')])).toEqual([true, false])
    await store.finish('c1', done)
    expect(await store.begin('c1')).toBe(false)
    expect(await (await openCommandStore(dir)).begin('c1')).toBe(false)
  })

  it.each([
    ['an unknown error code', { ok: false, error: { code: 'nope', message: 'x' } }],
    ['a success with an error', { ok: true, error: { code: 'internal', message: 'x' } }],
    ['a result that is not an object', { ok: true, result: 'n1' }],
  ])('refuses to store %s', async (_, result) => {
    const dir = await tempDir()
    const store = await openCommandStore(dir)
    await store.begin('c1')
    const bad = result as unknown as StoredResult
    await expect(store.finish('c1', bad)).rejects.toMatchObject({ code: 'internal' })
    expect(store.get('c1')).toEqual({ state: 'running' })
    const reopened = await openCommandStore(dir)
    expect(reopened.damaged).toEqual([])
    expect(reopened.get('c1')).toEqual({ state: 'running' })
  })

  it('stores the result as it was at the call', async () => {
    const store = await openCommandStore(await tempDir())
    const result = { ok: true, result: { nativeSessionId: 'n1' } }
    const finished = store.finish('c1', result)
    result.result.nativeSessionId = 'changed'
    await finished
    expect(store.get('c1')).toEqual({ state: 'done', result: done })
  })

  it('syncs the content before putting it in place, then the directory', async () => {
    const dir = await tempDir()
    const store = await openCommandStore(dir)
    await store.begin('c1')
    await expectSyncOrder(
      join(dir, 'c1.json'),
      () => store.finish('c1', done),
      () => store.begin('other'),
    )
  })

  it('does not acknowledge a command that has no result yet', async () => {
    const store = await openCommandStore(await tempDir())
    await store.begin('c1')
    await store.ack('c1')
    expect(store.get('c1')).toEqual({ state: 'running' })
  })

  it('refuses ids that could leave the directory', async () => {
    const dir = await tempDir()
    const store = await openCommandStore(dir)
    const invalid = { code: 'invalid_request' }
    for (const id of ['', '../x', 'a'.repeat(65)]) {
      await expect(store.begin(id)).rejects.toMatchObject(invalid)
      await expect(store.finish(id, done)).rejects.toMatchObject(invalid)
      await expect(store.ack(id)).rejects.toMatchObject(invalid)
      expect(() => store.get(id)).toThrow(expect.objectContaining(invalid))
    }
    expect(await readdir(dir)).toEqual([])
  })

  it('keeps damaged command ids across restarts until replaced, without touching the others', async () => {
    const dir = await tempDir()
    await (await openCommandStore(dir)).finish('good', done)
    await writeFile(join(dir, 'bad.json'), '{"version":1,"state":"done","result":{"ok":"yes"}}')
    await writeFile(join(dir, 'half.json'), '{"vers')
    await writeFile(join(dir, 'left.json.tmp'), 'x')
    const store = await openCommandStore(dir)
    expect(store.damaged.sort()).toEqual(['bad', 'half'])
    expect(store.unacked()).toEqual([{ commandId: 'good', result: done }])
    // 还没来得及写结果就重启，接着写到一半磁盘又满了。无论重启多少次都认识它们
    const again = await openCommandStore(dir)
    expect(again.damaged.sort()).toEqual(['bad', 'half'])
    await fillDiskMidWrite()
    await expect(again.finish('bad', failed)).rejects.toMatchObject({ code: 'storage_error' })
    const last = await openCommandStore(dir)
    expect(last.damaged.sort()).toEqual(['bad', 'half'])
    for (const id of last.damaged) {
      expect(await last.begin(id)).toBe(false)
      await last.finish(id, failed)
    }
    expect((await openCommandStore(dir)).get('bad')).toEqual({ state: 'done', result: failed })
    await Promise.all(last.damaged.map((id) => last.ack(id)))
    expect((await readdir(dir)).map((name) => name.replace(/\d+$/, 'N')).sort()).toEqual([
      'bad.json.damaged-N',
      'good.json',
      'half.json.damaged-N',
    ])
    expect((await openCommandStore(dir)).damaged).toEqual([])
  })

  it('throws storage_error when it cannot write, keeping what it had', async () => {
    const dir = await tempDir()
    const store = await openCommandStore(dir)
    await store.begin('c1')
    const restore = await breakDir(dir)
    const storage = { code: 'storage_error' }
    await expect(store.finish('c1', done)).rejects.toMatchObject(storage)
    await expect(store.begin('c2')).rejects.toMatchObject(storage)
    expect(store.get('c1')).toEqual({ state: 'running' })
    expect(store.get('c2')).toBeUndefined()
    await restore()
    await store.finish('c1', done)
    expect((await openCommandStore(dir)).unacked()).toEqual([{ commandId: 'c1', result: done }])
  })

  it('keeps the old file when the disk fills in the middle of replacing it', async () => {
    const dir = await tempDir()
    const store = await openCommandStore(dir)
    await store.begin('c1')
    const before = await readFile(join(dir, 'c1.json'), 'utf8')
    await fillDiskMidWrite()
    await expect(store.finish('c1', done)).rejects.toMatchObject({ code: 'storage_error' })
    expect(await readFile(join(dir, 'c1.json'), 'utf8')).toBe(before)
    expect(await readdir(dir)).toEqual(['c1.json'])
  })
})

it('结果写成后仍保留原回合关联，不能以不同内容覆盖', async () => {
  const dir = await tempDir()
  const store = await openCommandStore(dir)
  await store.begin('c1', 't1')
  await store.finish('c1', done)
  await store.finish('c1', done)
  const again = await openCommandStore(dir)
  expect(again.turnOf('c1')).toBe('t1')
  await expect(again.finish('c1', failed)).rejects.toMatchObject({ code: 'storage_error' })
  expect(again.get('c1')).toEqual({ state: 'done', result: done })
  await again.ack('c1')
  expect(again.turnOf('c1')).toBeUndefined()
})

it('备份损坏的指令后立刻退出，不让同一文件多个硬链接阻拦下一次启动', async () => {
  const dir = await tempDir()
  for (const folder of ['spool', 'commands', 'turns'])
    await mkdir(join(dir, folder), { recursive: true, mode: 0o700 })
  const path = join(dir, 'commands')
  await writeFile(join(path, 'c1.json'), '{}', { mode: 0o600 })
  expect((await openCommandStore(path)).damaged).toEqual(['c1'])
  await expect(inspectActive(dir, new AbortController().signal)).resolves.toBe(0)
})

it('结果已改名未同步时，只能重试原值', async () => {
  const dir = await tempDir()
  const store = await openCommandStore(dir)
  await store.begin('c1', 't1')
  const write = files.writeWhole
  const spy = vi.spyOn(files, 'writeWhole').mockImplementationOnce(async (...args) => {
    await write(...args)
    throw ioError('EIO')
  })
  await expect(store.finish('c1', done)).rejects.toMatchObject({ code: 'storage_error' })
  spy.mockRestore()
  expect((await openCommandStore(dir)).get('c1')).toEqual({ state: 'done', result: done })
  await expect(store.finish('c1', failed)).rejects.toMatchObject({ code: 'storage_error' })
  await store.finish('c1', done)
  expect(store.get('c1')).toEqual({ state: 'done', result: done })
})
