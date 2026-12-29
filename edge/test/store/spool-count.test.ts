import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { openSpool, type NewRecord } from '../../src/store/spool.js'
import {
  breakDir,
  cleanup,
  fileHandlePrototype,
  fillDiskMidWrite,
  ioError,
  tempDir,
} from './helpers.js'

afterEach(cleanup)

const message: NewRecord = {
  kind: 'agent_message',
  turnId: 't',
  at: '2026-12-28T00:00:00.000Z',
  nativeId: 'm',
  body: { text: '你好 🌍' },
}
const line = (seq: number) => JSON.stringify({ ...message, seq }) + '\n'
const full = { code: 'spool_full' }
const storage = { code: 'storage_error' }

it('counts entries across sessions without parsing or counting gaps in sequence numbers', async () => {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  expect(spool.pendingCount()).toBe(0)
  await spool.append('a', message, 70)
  await spool.append('a', message, 90)
  await spool.append('b', message)
  const parse = vi.spyOn(JSON, 'parse')
  expect(spool.pendingCount()).toBe(3)
  expect(parse).not.toHaveBeenCalled()
  parse.mockRestore()
  await spool.ack('a', 77)
  expect(spool.pendingCount()).toBe(2)
  const reopened = await openSpool(dir)
  expect(reopened.pendingCount()).toBe(2)
  await reopened.drop('a')
  expect(reopened.pendingCount()).toBe(1)
  await reopened.ack('b', 100)
  expect(reopened.pendingCount()).toBe(0)
})

it('finds exact batch boundaries before, at and between sparse sequence numbers', async () => {
  const dir = await tempDir()
  const ids = [2, 4, 8, 22, 71, 72, 73, 90, 999]
  await mkdir(dir)
  await writeFile(join(dir, 'a.jsonl'), '{"version":1,"next":1}\n' + ids.map(line).join(''))
  const spool = await openSpool(dir)
  for (const after of [0, ...ids.flatMap((id) => [id - 1, id, id + 1])]) {
    for (const limit of [0, 1, 3, Infinity]) {
      const expected = ids.filter((id) => id > after).slice(0, limit)
      expect(spool.pending('a', after, limit).map((row) => row.seq)).toEqual(expected)
    }
  }
  await spool.ack('a', 71)
  await spool.ack('a', 40)
  expect(spool.pendingCount()).toBe(4)
  expect(spool.pending('a', 72, 2).map((row) => row.seq)).toEqual([73, 90])
})

it('uses the exact UTF-8 bytes after appending, acknowledging, dropping and reopening', async () => {
  const dir = await tempDir()
  const options = { limitBytes: Buffer.byteLength(line(1) + line(2)) }
  const spool = await openSpool(dir, options)
  await spool.append('a', message)
  await spool.append('a', message)
  await expect(spool.append('a', message)).rejects.toMatchObject(full)
  const reopened = await openSpool(dir, options)
  await expect(reopened.append('a', message)).rejects.toMatchObject(full)
  await reopened.ack('a', 1)
  expect(await reopened.append('a', message)).toBe(3)
  await expect(reopened.append('a', message)).rejects.toMatchObject(full)
  await reopened.drop('a')
  expect(await reopened.append('a', message)).toBe(1)
  expect(reopened.pendingCount()).toBe(1)
})

it('changes neither count nor byte budget on a failed append, acknowledgement or drop', async () => {
  const dir = await tempDir()
  const spool = await openSpool(dir, { limitBytes: Buffer.byteLength(line(1) + line(2)) })
  await spool.append('a', message)
  await fillDiskMidWrite()
  await expect(spool.append('a', message)).rejects.toMatchObject(storage)
  expect(spool.pendingCount()).toBe(1)
  expect(await spool.append('a', message)).toBe(2)
  await expect(spool.append('a', message)).rejects.toMatchObject(full)
  vi.spyOn(await fileHandlePrototype(), 'sync').mockRejectedValueOnce(ioError('EIO'))
  await expect(spool.ack('a', 1)).rejects.toMatchObject(storage)
  const restore = await breakDir(dir)
  await expect(spool.drop('a')).rejects.toMatchObject(storage)
  await restore()
  expect(spool.pendingCount()).toBe(2)
  await expect(spool.append('a', message)).rejects.toMatchObject(full)
  await spool.ack('a', 1)
  expect(await spool.append('a', message)).toBe(3)
  expect((await openSpool(dir)).pendingCount()).toBe(2)
})

it('counts only usable lines even when the repaired file cannot be written yet', async () => {
  const dir = await tempDir()
  await mkdir(dir)
  const raw = '{"version":1,"next":1}\n' + line(1) + 'damaged\n' + line(3) + 'unfinished'
  await writeFile(join(dir, 'a.jsonl'), raw)
  await fillDiskMidWrite()
  const spool = await openSpool(dir, { limitBytes: Buffer.byteLength(line(1) + line(3)) + 1 })
  expect(spool.damaged).toEqual(['a'])
  expect(spool.pendingCount()).toBe(2)
  expect(await spool.append('a', message)).toBe(4)
  await expect(spool.append('a', message)).rejects.toMatchObject(full)
  expect((await openSpool(dir)).pendingCount()).toBe(3)
})
