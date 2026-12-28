import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openCommandStore, type StoredResult } from '../../src/store/commands.js'
import { breakDir, cleanup, expectSyncOrder, fillDiskMidWrite, modes, tempDir } from './helpers.js'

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

  it('puts damaged files aside without touching the others', async () => {
    const dir = await tempDir()
    await (await openCommandStore(dir)).finish('good', done)
    await writeFile(join(dir, 'bad.json'), '{"version":1,"state":"done","result":{"ok":"yes"}}')
    await writeFile(join(dir, 'half.json'), '{"vers')
    await writeFile(join(dir, 'left.json.tmp'), 'x')
    const store = await openCommandStore(dir)
    expect(store.damaged.sort()).toEqual(['bad', 'half'])
    expect(store.unacked()).toEqual([{ commandId: 'good', result: done }])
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
