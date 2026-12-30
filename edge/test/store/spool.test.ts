import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openSpool, type NewRecord } from '../../src/store/spool.js'
import {
  breakDir,
  cleanup,
  fileHandlePrototype,
  fillDiskMidWrite,
  gate,
  ioError,
  modes,
  tempDir,
} from './helpers.js'

afterEach(cleanup)

const at = '2026-12-28T00:00:00.000Z'
const message = (text = 'hello'): NewRecord => ({
  kind: 'agent_message',
  turnId: 't1',
  at,
  nativeId: 'm1',
  body: { text },
})
const approval: NewRecord = {
  kind: 'approval_requested',
  turnId: 't1',
  at,
  body: { approvalId: 'a1', toolKind: 'execute', title: 'ls', detail: {}, options: [] },
}
const others: NewRecord[] = [
  { kind: 'approval_resolved', turnId: 't1', at, body: { approvalId: 'a1', outcome: 'expired' } },
  { kind: 'turn_end', turnId: 't1', at, body: { reason: 'completed' } },
  { kind: 'notice', turnId: 't1', at, body: { code: 'spool_full', message: 'full' } },
]

const fileOf = (dir: string, sessionId = 's1') => join(dir, `${sessionId}.jsonl`)
const lines = async (dir: string) => (await readFile(fileOf(dir), 'utf8')).split('\n')
const seqs = (records: { seq: number }[]) => records.map((record) => record.seq)
const set = async (dir: string) =>
  (await readdir(dir)).filter((name) => name.includes('.damaged')).sort()

/** 暂存里放好 `count` 条记录，返回目录 */
async function filled(count: number): Promise<string> {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  for (let i = 1; i <= count; i++) await spool.append('s1', message(`record ${i}`))
  return dir
}

describe('keeping records', () => {
  it('has the same records and goes on numbering after reopening', async () => {
    const dir = await tempDir()
    const first = await openSpool(dir)
    expect(await first.append('s1', message('one'))).toBe(1)
    expect(await first.append('s1', approval)).toBe(2)
    expect(await first.append('s2', message('other'))).toBe(1)

    const second = await openSpool(dir)
    expect(second.sessions().sort()).toEqual(['s1', 's2'])
    expect(second.pending('s1')).toEqual(first.pending('s1'))
    expect(second.pending('s1')).toEqual([
      { ...message('one'), seq: 1 },
      { ...approval, seq: 2 },
    ])
    expect(await second.append('s1', message())).toBe(3)
    expect(second.damaged).toEqual([])
  })

  it('writes a version line and one line per record, readable only by the owner', async () => {
    const dir = await filled(1)
    expect(await lines(dir)).toEqual([
      '{"version":1,"next":1}',
      JSON.stringify({ ...message('record 1'), seq: 1 }),
      '',
    ])
    expect(await modes(dir)).toEqual({ '.': 0o700, 's1.jsonl': 0o600 })
  })

  it('numbers concurrent appends in the order of the calls', async () => {
    const dir = await tempDir()
    const spool = await openSpool(dir)
    const texts = Array.from({ length: 20 }, (_, i) => `n${i}`)
    const numbers = await Promise.all(texts.map((text) => spool.append('s1', message(text))))
    expect(numbers).toEqual(texts.map((_, i) => i + 1))
    const kept = (await openSpool(dir)).pending('s1')
    expect(kept.map((r) => r.kind === 'agent_message' && r.body.text)).toEqual(texts)
  })

  it('takes the next number from lastSeq when that is higher', async () => {
    const spool = await openSpool(await tempDir())
    expect(await spool.append('s1', message(), 40)).toBe(41)
    expect(await spool.append('s1', message(), 3)).toBe(42)
  })

  it('gives only what comes after a number, if asked to', async () => {
    const spool = await openSpool(await filled(3))
    expect(seqs(spool.pending('s1', 1))).toEqual([2, 3])
    expect(spool.pending('s1', 3)).toEqual([])
    expect(spool.pending('nobody', 1)).toEqual([])
  })

  it('gives no more than asked for, and does not parse the others', async () => {
    const spool = await openSpool(await filled(5))
    const parse = vi.spyOn(JSON, 'parse')
    expect(seqs(spool.pending('s1', 1, 2))).toEqual([2, 3])
    expect(parse).toHaveBeenCalledTimes(2)
    expect(seqs(spool.pending('s1', 3, 2))).toEqual([4, 5])
    expect(seqs(spool.pending('s1', 4, 2))).toEqual([5])
  })

  it('refuses ids that could leave the directory', async () => {
    const dir = await tempDir()
    const spool = await openSpool(dir)
    const invalid = expect.objectContaining({ code: 'invalid_request' })
    for (const id of ['', '../x', 'a/b', 'a.b', 'a'.repeat(65)]) {
      await expect(spool.append(id, message())).rejects.toEqual(invalid)
      await expect(spool.ack(id, 1)).rejects.toEqual(invalid)
      await expect(spool.drop(id)).rejects.toEqual(invalid)
      expect(() => spool.pending(id)).toThrow(invalid)
    }
    expect(await readdir(dir)).toEqual([])
    expect(await spool.append('A-z_9'.padEnd(64, '0'), message())).toBe(1)
  })
})

describe('acknowledging', () => {
  it('removes the records from the file and keeps the numbering', async () => {
    const dir = await filled(3)
    const spool = await openSpool(dir)
    await spool.ack('s1', 2)
    expect(seqs(spool.pending('s1'))).toEqual([3])
    expect(await readFile(fileOf(dir), 'utf8')).not.toContain('record 2')
    await spool.ack('s1', 3)
    expect(spool.sessions()).toEqual([])
    expect(await lines(dir)).toEqual(['{"version":1,"next":4}', ''])

    const reopened = await openSpool(dir)
    expect(reopened.sessions()).toEqual([])
    expect(await reopened.append('s1', message())).toBe(4)
  })

  it('remembers only the latest end across partial and complete acknowledgments', async () => {
    const dir = await tempDir()
    const first = await openSpool(dir)
    const end = (turnId: string): NewRecord => ({
      kind: 'turn_end',
      turnId,
      at,
      body: { reason: 'completed' },
    })
    await first.append('s1', end('t1'))
    await first.ack('s1', 1)
    const second = await openSpool(dir)
    expect(second.lastEndedTurn('s1')).toBe('t1')
    expect(second.lastEndedTurn('s2')).toBeUndefined()
    await second.append('s1', { ...message(), turnId: 't2' })
    await second.append('s1', end('t2'))
    expect((await openSpool(dir)).lastEndedTurn('s1')).toBe('t2')
    await second.ack('s1', 2)
    expect((await openSpool(dir)).lastEndedTurn('s1')).toBe('t2')
    await second.ack('s1', 3)
    const third = await openSpool(dir)
    expect(third.lastEndedTurn('s1')).toBe('t2')
    expect(third.sessions()).toEqual([])
    expect(await lines(dir)).toEqual(['{"version":1,"next":4,"lastEnd":"t2"}', ''])
    await third.drop('s1')
    expect(third.lastEndedTurn('s1')).toBeUndefined()
    expect((await openSpool(dir)).lastEndedTurn('s1')).toBeUndefined()
  })

  it.each(['corrupted', 'truncated'])(
    'does not count a %s unconfirmed end as acknowledged after a partial rewrite',
    async (damage) => {
      const dir = await tempDir()
      const spool = await openSpool(dir)
      const end = (turnId: string): NewRecord => ({
        kind: 'turn_end',
        turnId,
        at,
        body: { reason: 'completed' },
      })
      await spool.append('s1', end('t1'))
      await spool.append('s1', { ...message(), turnId: 't2' })
      await spool.append('s1', end('t2'))
      await spool.ack('s1', 2)
      const [header, pending] = await lines(dir)
      expect((await openSpool(dir)).lastEndedTurn('s1')).toBe('t2')
      const broken = damage === 'corrupted' ? 'invalid\n' : pending!.slice(0, -3)
      await writeFile(fileOf(dir), header + '\n' + broken)
      const reopened = await openSpool(dir)
      expect(reopened.pending('s1')).toEqual([])
      expect(reopened.lastEndedTurn('s1')).toBe('t1')
      expect((await openSpool(dir)).lastEndedTurn('s1')).toBe('t1')
    },
  )

  it('ignores an end from a header with an invalid next sequence', async () => {
    const dir = await tempDir()
    await mkdir(dir)
    const line = JSON.stringify({ ...message(), seq: 1 })
    await writeFile(fileOf(dir), '{"version":1,"next":0,"lastEnd":"t1"}\n' + line + '\n')
    const spool = await openSpool(dir)
    expect(spool.damaged).toEqual(['s1'])
    expect(spool.lastEndedTurn('s1')).toBeUndefined()
  })

  it('reads an unconfirmed end from a legacy file, then preserves it on acknowledgment', async () => {
    const dir = await tempDir()
    await mkdir(dir)
    const end = { kind: 'turn_end', turnId: 't1', body: { reason: 'completed' }, seq: 1, at }
    await writeFile(fileOf(dir), '{"version":1,"next":1}\n' + JSON.stringify(end) + '\n')
    const spool = await openSpool(dir)
    expect(spool.damaged).toEqual([])
    expect(spool.lastEndedTurn('s1')).toBe('t1')
    await spool.ack('s1', 1)
    expect((await openSpool(dir)).lastEndedTurn('s1')).toBe('t1')
  })

  it('does nothing for an older number or an unknown session', async () => {
    const dir = await filled(3)
    const spool = await openSpool(dir)
    await spool.ack('s1', 2)
    await spool.ack('s1', 1)
    await spool.ack('nobody', 5)
    expect(seqs(spool.pending('s1'))).toEqual([3])
    expect(await readdir(dir)).toEqual(['s1.jsonl'])
  })

  it('moves the next number up when the center is ahead', async () => {
    const dir = await filled(2)
    const spool = await openSpool(dir)
    await spool.ack('s1', 10)
    expect(spool.pending('s1')).toEqual([])
    expect(await (await openSpool(dir)).append('s1', message())).toBe(11)
  })

  it('forgets a dropped session, in the order of the calls', async () => {
    const dir = await filled(2)
    const spool = await openSpool(dir)
    const done = Promise.all([
      spool.append('s1', message('before')),
      spool.drop('s1'),
      spool.append('s1', message('after')),
    ])
    expect(await done).toEqual([3, undefined, 1])
    expect((await openSpool(dir)).pending('s1')).toEqual([{ ...message('after'), seq: 1 }])
    await spool.drop('s1')
    await spool.drop('nobody')
    expect(await readdir(dir)).toEqual([])
  })
})

describe('the size limit', () => {
  const size = Buffer.byteLength(`${JSON.stringify({ ...message(), seq: 1 })}\n`)

  it('accepts until the unacknowledged bytes reach the limit, one record may go over', async () => {
    const dir = await tempDir()
    const spool = await openSpool(dir, { limitBytes: size + 1 })
    await spool.append('s1', message())
    await spool.append('s1', message())
    const full = expect.objectContaining({ code: 'spool_full' })
    await expect(spool.append('s1', message())).rejects.toEqual(full)
    await expect(spool.append('s1', approval)).rejects.toEqual(full)
    for (const record of others) await spool.append('s1', record)
    expect(seqs(spool.pending('s1'))).toEqual([1, 2, 3, 4, 5])
    // 别的会话不受影响，确认之后又能写
    await spool.append('s2', message())
    await spool.ack('s1', 5)
    expect(await spool.append('s1', message())).toBe(6)
  })

  it('refuses at exactly the limit, also after reopening', async () => {
    const dir = await tempDir()
    await (await openSpool(dir)).append('s1', message())
    const spool = await openSpool(dir, { limitBytes: size })
    await expect(spool.append('s1', message())).rejects.toThrow('spool')
    await (await openSpool(dir, { limitBytes: size + 1 })).append('s1', message())
  })

  it('is 16 MiB by default', async () => {
    const spool = await openSpool(await tempDir())
    const text = 'x'.repeat(1024 * 1024)
    for (let i = 0; i < 16; i++) await spool.append('s1', message(text))
    await expect(spool.append('s1', message())).rejects.toMatchObject({ code: 'spool_full' })
  })
})

describe('the size of one record', () => {
  const bare = Buffer.byteLength(JSON.stringify({ ...message(''), seq: 1 }))
  /** 写成 JSON 之后正好这么多字节 */
  const sized = (bytes: number) => message('x'.repeat(bytes - bare))
  const MAX = 2 * 1024 * 1024

  it('is at most 2 MiB, a longer one uses no number', async () => {
    const dir = await tempDir()
    const spool = await openSpool(dir)
    const tooLong = { code: 'internal' }
    await expect(spool.append('s1', sized(MAX + 1))).rejects.toMatchObject(tooLong)
    expect(await spool.append('s1', sized(MAX))).toBe(1)
    await expect(spool.append('s1', sized(MAX + 1))).rejects.toMatchObject(tooLong)
    expect(await spool.append('s1', message())).toBe(2)
    const reopened = await openSpool(dir)
    expect(reopened.damaged).toEqual([])
    expect(seqs(reopened.pending('s1'))).toEqual([1, 2])
  })

  it('does not matter for one that is there already', async () => {
    const dir = await filled(1)
    const long = { ...sized(MAX + 1), seq: 2 }
    await writeFile(fileOf(dir), `${JSON.stringify(long)}\n`, { flag: 'a' })
    const spool = await openSpool(dir)
    expect(spool.damaged).toEqual([])
    expect(spool.pending('s1')[1]).toEqual(long)
    expect(await spool.append('s1', message())).toBe(3)
  })
})

describe('damaged files', () => {
  it('drops an unfinished last line without calling it damage', async () => {
    const dir = await filled(2)
    await writeFile(fileOf(dir), `{"kind":"agent_message","body":"${'x'.repeat(500)}`, {
      flag: 'a',
    })
    const spool = await openSpool(dir)
    expect(spool.damaged).toEqual([])
    expect(seqs(spool.pending('s1'))).toEqual([1, 2])
    expect(await spool.append('s1', message('next'))).toBe(3)
    expect((await lines(dir)).slice(4)).toEqual([''])
    expect(seqs((await openSpool(dir)).pending('s1'))).toEqual([1, 2, 3])
    expect(await set(dir)).toEqual([])
  })

  it.each([
    ['is not JSON', () => 'garbage'],
    ['does not follow the protocol', (line: string) => line.replace('"record 2"', '""')],
    ['does not count up', (line: string) => line.replace('"seq":2', '"seq":1')],
  ])('skips only a line that %s', async (_, spoil) => {
    const dir = await filled(3)
    const content = await lines(dir)
    content[2] = spoil(content[2]!)
    await writeFile(fileOf(dir), content.join('\n'))

    const spool = await openSpool(dir)
    expect(spool.damaged).toEqual(['s1'])
    expect(seqs(spool.pending('s1'))).toEqual([1, 3])
    const [aside, ...more] = await set(dir)
    expect(more).toEqual([])
    expect(aside).toMatch(/^s1\.jsonl\.damaged-\d+/)
    expect(await readFile(join(dir, aside!), 'utf8')).toBe(content.join('\n'))

    const again = await openSpool(dir)
    expect(again.damaged).toEqual([])
    expect(seqs(again.pending('s1'))).toEqual([1, 3])
    expect(await again.append('s1', message())).toBe(4)
  })

  it('keeps the records after a broken first line and numbers on from them', async () => {
    const dir = await filled(2)
    const content = await lines(dir)
    content[0] = '{"vers'
    await writeFile(fileOf(dir), content.join('\n'))
    const spool = await openSpool(dir)
    expect(spool.damaged).toEqual(['s1'])
    expect(seqs(spool.pending('s1'))).toEqual([1, 2])
    expect(await spool.append('s1', message())).toBe(3)
  })

  it.each([
    ['a broken first line and nothing else', 'garbage\n'],
    ['nothing at all', ''],
  ])('relies on lastSeq for a file with %s', async (_, content) => {
    const dir = await filled(0)
    await writeFile(fileOf(dir), content)
    const spool = await openSpool(dir)
    expect(spool.damaged).toEqual(['s1'])
    expect(spool.sessions()).toEqual([])
    expect(await set(dir)).toHaveLength(1)
    expect(await spool.append('s1', message(), 7)).toBe(8)
  })

  const header = '{"version":1,"next":1}'
  const record = (seq: number) => JSON.stringify({ ...message(), seq })

  it.each([
    ['the last of three lines', [header, record(1), record(2), 'garbage'], 4],
    ['the only record line', [header, 'garbage'], 2],
    ['a line, after a jump', [header, 'garbage', record(41)], 42],
    ['the first line and the last record', ['garbage', record(1), 'garbage'], 3],
    ['a line that still shows its number', [header, '{"seq":90,"kind":"?"}'], 91],
    ['the format version', ['{"version":2,"next":9}', 'whatever', 'more'], 11],
    ['the format version, with numbers', ['{"version":2,"next":9}', record(20)], 21],
  ])('does not reuse a number after damage to %s', async (_, content, expected) => {
    const dir = await filled(0)
    await writeFile(fileOf(dir), `${content.join('\n')}\n`)
    expect((await openSpool(dir)).damaged).toEqual(['s1'])
    const spool = await openSpool(dir)
    expect(spool.damaged).toEqual([])
    expect(await spool.append('s1', message())).toBe(expected)
  })

  it('uses nothing from a file of an unknown format version', async () => {
    const dir = await filled(0)
    await writeFile(fileOf(dir), `{"version":2,"next":9}\n${record(1)}\n`)
    expect((await openSpool(dir)).pending('s1')).toEqual([])
  })

  it('opens the other sessions when the disk is too full to rewrite a damaged one', async () => {
    const dir = await filled(2)
    await (await openSpool(dir)).append('s2', message())
    await writeFile(fileOf(dir), 'garbage\n', { flag: 'a' })

    for (let attempt = 0; attempt < 2; attempt++) {
      await fillDiskMidWrite()
      const spool = await openSpool(dir)
      expect(spool.damaged).toEqual(['s1'])
      expect(seqs(spool.pending('s1'))).toEqual([1, 2])
      expect(seqs(spool.pending('s2'))).toEqual([1])
      expect(await set(dir)).toHaveLength(1)
    }

    await fillDiskMidWrite()
    const spool = await openSpool(dir)
    expect(await spool.append('s1', message())).toBe(4)
    const reopened = await openSpool(dir)
    expect(reopened.damaged).toEqual([])
    expect(seqs(reopened.pending('s1'))).toEqual([1, 2, 4])
    expect(await set(dir)).toHaveLength(1)
  })

  it('never overwrites an earlier damaged file', async () => {
    const dir = await filled(0)
    vi.spyOn(Date, 'now').mockReturnValue(1000)
    for (const content of ['first\n', 'second\n']) {
      await writeFile(fileOf(dir), content)
      await openSpool(dir)
    }
    const kept = await Promise.all(
      (await set(dir)).map((name) => readFile(join(dir, name), 'utf8')),
    )
    expect(kept.sort()).toEqual(['first\n', 'second\n'])
  })

  it('removes its own leftover temporary files and leaves other files alone', async () => {
    const dir = await filled(1)
    for (const name of ['s1.jsonl.tmp', 'notes.txt', 'a.b.jsonl']) {
      await writeFile(join(dir, name), 'x')
    }
    const spool = await openSpool(dir)
    expect(spool.sessions()).toEqual(['s1'])
    expect((await readdir(dir)).sort()).toEqual(['a.b.jsonl', 'notes.txt', 's1.jsonl'])
  })

  it('fails to open, renaming nothing, when a file cannot be read', async () => {
    const dir = await filled(1)
    await mkdir(fileOf(dir, 's2'))
    await expect(openSpool(dir)).rejects.toMatchObject({
      code: 'storage_error',
      message: expect.not.stringContaining(dir),
    })
    expect((await readdir(dir)).sort()).toEqual(['s1.jsonl', 's2.jsonl'])
  })
})

describe('when writing fails', () => {
  const storage = expect.objectContaining({ code: 'storage_error' })

  it('throws storage_error and works again afterwards', async () => {
    const dir = await filled(2)
    const spool = await openSpool(dir)
    const restore = await breakDir(dir)
    await expect(spool.append('s1', message('lost'))).rejects.toEqual(storage)
    await expect(spool.append('s2', message('lost'))).rejects.toEqual(storage)
    await expect(spool.ack('s1', 1)).rejects.toEqual(storage)
    await expect(spool.drop('s1')).rejects.toEqual(storage)
    expect(seqs(spool.pending('s1'))).toEqual([1, 2])
    expect(spool.sessions()).toEqual(['s1'])
    await restore()

    expect(await spool.append('s1', message())).toBe(3)
    expect(await spool.append('s2', message())).toBe(1)
    await spool.ack('s1', 1)
    expect(seqs((await openSpool(dir)).pending('s1'))).toEqual([2, 3])
  })

  it('keeps good records on both sides of a half-written one', async () => {
    const dir = await filled(1)
    const spool = await openSpool(dir)
    await fillDiskMidWrite()
    await expect(spool.append('s1', message('x'.repeat(500)))).rejects.toEqual(storage)
    expect(seqs(spool.pending('s1'))).toEqual([1])
    expect(await spool.append('s1', message('after'))).toBe(2)
    const reopened = await openSpool(dir)
    expect(reopened.damaged).toEqual([])
    expect(reopened.pending('s1')).toEqual(spool.pending('s1'))
    expect((await lines(dir)).slice(3)).toEqual([''])
  })

  it('cuts the half line off before the next write when it could not at once', async () => {
    const dir = await filled(1)
    const spool = await openSpool(dir)
    const prototype = await fileHandlePrototype()
    const truncate = prototype.truncate
    let calls = 0
    // 写之前的那次截断照常，出错后补做的那次失败
    vi.spyOn(prototype, 'truncate').mockImplementation(function (this: typeof prototype, length) {
      if (++calls === 2) return Promise.reject(ioError('EIO'))
      return truncate.call(this, length)
    })
    await fillDiskMidWrite()
    await expect(spool.append('s1', message('x'.repeat(500)))).rejects.toEqual(storage)
    expect((await lines(dir)).at(-1)).not.toBe('')

    expect(await spool.append('s1', message('after'))).toBe(2)
    // 版本行、两条记录，结尾没有半行的残余
    expect((await lines(dir)).slice(3)).toEqual([''])
    expect((await openSpool(dir)).damaged).toEqual([])
  })

  it('does not report a record before it is synced', async () => {
    const dir = await filled(1)
    const spool = await openSpool(dir)
    const prototype = await fileHandlePrototype()
    const datasync = prototype.datasync
    const reached = gate()
    const released = gate()
    vi.spyOn(prototype, 'datasync').mockImplementationOnce(async function (this: typeof prototype) {
      reached.open()
      await released.opened
      await datasync.call(this)
    })
    let resolved = false
    const appended = spool.append('s1', message()).then(() => (resolved = true))
    await Promise.race([reached.opened, appended])
    // 另一个会话完整写一遍。不等落盘就返回的实现，到这时早该返回了
    await spool.append('s2', message())
    expect(resolved).toBe(false)
    expect(seqs(spool.pending('s1'))).toEqual([1])
    released.open()
    await appended
    expect(seqs(spool.pending('s1'))).toEqual([1, 2])
  })

  it('does not keep a record whose sync failed', async () => {
    const dir = await filled(1)
    const spool = await openSpool(dir)
    const prototype = await fileHandlePrototype()
    vi.spyOn(prototype, 'datasync').mockRejectedValueOnce(ioError('EIO'))
    await expect(spool.append('s1', message('lost'))).rejects.toEqual(storage)
    expect(seqs((await openSpool(dir)).pending('s1'))).toEqual([1])
    expect(await spool.append('s1', message())).toBe(2)
  })

  it('syncs the directory after creating and after replacing a file', async () => {
    const spool = await openSpool(await tempDir())
    const sync = vi.spyOn(await fileHandlePrototype(), 'sync')
    await spool.append('s1', message())
    expect(sync).toHaveBeenCalledTimes(1)
    await spool.ack('s1', 1)
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('writes the whole file again after a replacement that may not have lasted', async () => {
    const dir = await filled(3)
    const spool = await openSpool(dir)
    vi.spyOn(await fileHandlePrototype(), 'sync').mockRejectedValueOnce(ioError('EIO'))
    await expect(spool.ack('s1', 2)).rejects.toEqual(storage)
    expect(seqs(spool.pending('s1'))).toEqual([1, 2, 3])
    await spool.append('s1', message())
    expect(seqs((await openSpool(dir)).pending('s1'))).toEqual([1, 2, 3, 4])
  })
})

describe('what is written', () => {
  const badAt = { ...message(), at: '2026-12-28T00:00:00Z' }
  const badDuration: NewRecord = {
    kind: 'turn_end',
    turnId: 't1',
    at,
    body: { reason: 'completed', durationMs: 1.5 },
  }

  it.each([
    ['an empty text', message('')],
    ['a fractional duration', badDuration],
    ['a time without milliseconds', badAt],
  ])('refuses %s, using no number', async (_, record) => {
    const dir = await filled(1)
    const spool = await openSpool(dir)
    await expect(spool.append('s1', record)).rejects.toMatchObject({ code: 'internal' })
    await expect(spool.append('s2', record)).rejects.toMatchObject({ code: 'internal' })
    expect(spool.sessions()).toEqual(['s1'])
    expect(await spool.append('s1', message())).toBe(2)
    const reopened = await openSpool(dir)
    expect(reopened.damaged).toEqual([])
    expect(seqs(reopened.pending('s1'))).toEqual([1, 2])
  })

  it('is the record as it was at the call, and pending() hands out copies', async () => {
    const spool = await openSpool(await tempDir())
    const body = { text: 'as called' }
    const appended = spool.append('s1', {
      ...message(),
      kind: 'agent_message',
      nativeId: 'm',
      body,
    })
    body.text = 'changed'
    await appended
    const [first] = spool.pending('s1')
    if (first?.kind === 'agent_message') first.body.text = 'changed'
    expect(spool.pending('s1')).toMatchObject([{ body: { text: 'as called' } }])
  })
})

describe('a file changed behind our back', () => {
  it.each([
    ['deleted', (path: string) => rm(path)],
    ['cut short', (path: string) => truncate(path, 30)],
    ['emptied', (path: string) => truncate(path, 0)],
  ])('is written again from memory after being %s', async (_, spoil) => {
    const dir = await filled(2)
    const spool = await openSpool(dir)
    await spoil(fileOf(dir))
    expect(await spool.append('s1', message())).toBe(3)
    expect(await readFile(fileOf(dir), 'utf8')).not.toContain('\0')
    const reopened = await openSpool(dir)
    expect(reopened.damaged).toEqual([])
    expect(seqs(reopened.pending('s1'))).toEqual([1, 2, 3])
  })

  it('is replaced as a whole by the write after a failed one', async () => {
    const dir = await filled(1)
    const spool = await openSpool(dir)
    const before = (await stat(fileOf(dir))).ino
    await fillDiskMidWrite()
    await expect(spool.append('s1', message())).rejects.toMatchObject({ code: 'storage_error' })
    await spool.append('s1', message())
    expect((await stat(fileOf(dir))).ino).not.toBe(before)
  })
})

describe('being killed', () => {
  const script = fileURLToPath(new URL('./append-until-killed.mjs', import.meta.url))

  /** 报告了若干行之后杀掉，返回它报告过的全部内容 */
  async function runAndKill(dir: string, after: number): Promise<string[]> {
    const child = spawn(process.execPath, ['--no-warnings', script, dir], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const reports: string[] = []
    const output = createInterface({ input: child.stdout })
    output.on('line', (line) => {
      reports.push(line)
      if (reports.length === after) child.kill('SIGKILL')
    })
    const [[, signal]] = await Promise.all([once(child, 'exit'), once(output, 'close')])
    expect(signal).toBe('SIGKILL')
    return reports
  }

  it('loses no reported record, 20 times over', { timeout: 120_000 }, async () => {
    const dir = await tempDir()
    let highest = 0
    let acked = 0
    const reported = new Set<number>()
    for (let round = 0; round < 20; round++) {
      for (const line of await runAndKill(dir, 1 + Math.floor(Math.random() * 40))) {
        const [what, number] = line.split(' ')
        if (what === 'acking') acked = Math.max(acked, Number(number))
        else {
          expect(Number(number)).toBeGreaterThan(highest)
          highest = Number(number)
          reported.add(highest)
        }
      }
      const spool = await openSpool(dir)
      expect(spool.damaged).toEqual([])
      const kept = seqs(spool.pending('s1'))
      expect(kept).toEqual([...new Set(kept)].sort((a, b) => a - b))
      expect(kept).toEqual(expect.arrayContaining([...reported].filter((seq) => seq > acked)))
      // 落了盘但没来得及报告的编号也算用掉了
      highest = Math.max(highest, ...kept)
    }
  })
})

it.each(['progress', 'missing', 'order', 'body', 'receipt', 'partial'])(
  '新模式遇到 %s 损坏时停住本会话，原件不被改写',
  async (fault) => {
    const dir = await tempDir()
    const spool = await openSpool(dir)
    for (let i = 1; i <= 3; i++)
      await spool.appendTracked('s1', { ...message('stored-' + i), eventId: 'e' + i })
    await spool.appendTracked('other', { ...message(), eventId: 'ok' })
    const file = fileOf(dir)
    if (fault === 'progress') await truncate(join(dir, 's1.progress'))
    if (fault === 'receipt') await truncate(join(dir, 's1.txn'))
    if (fault === 'missing') await rm(file)
    if (fault === 'body')
      await writeFile(file, (await readFile(file, 'utf8')).replace('stored-1', 'changed'))
    if (fault === 'order') {
      const current = await lines(dir)
      current.splice(1, 1)
      await writeFile(file, current.join('\n'))
    }
    if (fault === 'partial') await truncate(file, (await stat(file)).size - 4)
    const orig = await readFile(file).catch(() => null)
    const again = await openSpool(dir)
    expect(again.damaged).toEqual(['s1'])
    expect(again.sessions()).toEqual(['other'])
    expect(() => again.assertReady('s1')).toThrow()
    expect(again.pending('s1')).toEqual([])
    expect(await again.appendTracked('other', { ...message(), eventId: 'next' })).toBe(2)
    await expect(again.append('s1', message())).rejects.toMatchObject({ code: 'storage_error' })
    expect(await readFile(file).catch(() => null)).toEqual(orig)
  },
)

it('断电留下的半行只能用原预留事件补齐，重试成功前阻止派活', async () => {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  await spool.appendTracked('s1', { ...message('one'), eventId: 'one' })
  const addition = { ...message('two'), eventId: 'two' }
  const prototype = await fileHandlePrototype()
  const original = prototype.datasync
  vi.spyOn(prototype, 'datasync')
    .mockImplementationOnce(original)
    .mockRejectedValueOnce(ioError('ENOSPC'))
  await expect(spool.appendTracked('s1', addition)).rejects.toMatchObject({ code: 'storage_error' })
  expect(spool.paused()).toEqual(['s1'])
  expect(() => spool.assertReady('s1')).toThrow()
  expect(spool.pending('s1')).toMatchObject([{ seq: 1, eventId: 'one' }])
  await writeFile(fileOf(dir), '{"eventId":"two",', { flag: 'a' })
  const again = await openSpool(dir)
  expect(again.paused()).toEqual([])
  expect(again.pending('s1')).toMatchObject([
    { seq: 1, eventId: 'one' },
    { seq: 2, eventId: 'two' },
  ])
  expect(await again.appendTracked('s1', addition)).toBe(2)
  again.assertReady('s1')
})
