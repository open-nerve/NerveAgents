import { join } from 'node:path'
import { appendFile, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { it, expect, afterEach, vi } from 'vitest'
import type { RecordsAck } from '@nerveagents/protocol'
import { openSpool, type NewRecord } from '../../src/store/spool.js'
import * as files from '../../src/store/files.js'
import {
  cleanup,
  tempDir,
  gate,
  ioError,
  fillDiskMidWrite,
  fileHandlePrototype,
} from './helpers.js'
import {
  expectRecovery,
  rejectedApproval,
  receiptChecks,
  type RecoveryEvent,
} from './recovery-cases.js'

afterEach(cleanup)
const at = '2026-12-30T00:00:00.000Z'
const base = { at, turnId: 't1' }
const call = (eventId = 'e1'): NewRecord => ({
  ...base,
  eventId,
  kind: 'tool_call',
  body: {
    callKey: 'k1',
    summary: { action: 'run_command', status: 'running', runtime: 'input', history: 'unknown' },
  },
})
const request = (index: number) => {
  const { seq, sessionId, ...event } = rejectedApproval[index]!
  expect([seq, sessionId]).toEqual([index + 1, 's1'])
  return { ...event, at } as NewRecord
}
const ack = (ackedSeq: number): RecordsAck => ({ type: 'records_ack', sessionId: 's1', ackedSeq })
const refused: RecordsAck = { ...ack(2), rejected: [{ seq: 2, reason: 'approval_unavailable' }] }
const failure = { code: 'storage_error' }

it.each(['reservation', 'queue', 'progress', 'commit'] as const)(
  '追加事务在 %s 落盘后中止，再开两次只补原位',
  async (step) => {
    const dir = await tempDir()
    const spool = await openSpool(dir)
    const write = files.writeWhole
    let n = 0
    const spy = vi.spyOn(files, 'writeWhole').mockImplementation(async (path, data, ...rest) => {
      await write(path, data, ...rest)
      if (++n === ['reservation', 'queue', 'progress', 'commit'].indexOf(step) + 1)
        throw ioError('EIO')
    })
    await expect(spool.appendTracked('s1', call(), 40)).rejects.toMatchObject(failure)
    spy.mockRestore()
    expect(spool.pending('s1')).toEqual([])
    expect(spool.progress('s1', 't1')).toEqual([])
    const expected = { ...call(), seq: 41 }
    for (let i = 0; i < 2; i++) {
      const next = await openSpool(dir)
      expect(next.pending('s1')).toEqual([expected])
      expect(next.progress('s1', 't1')).toMatchObject([expected])
      expect(await next.appendTracked('s1', call(), 40)).toBe(41)
      expect(next.confirmed('s1')).toBe(0)
    }
  },
)

it('进度未落盘时禁止直发、补发和确认，另一会话照常', async () => {
  const spool = await openSpool(await tempDir())
  const write = files.writeWhole
  const entered = gate(),
    resume = gate()
  vi.spyOn(files, 'writeWhole').mockImplementation(async (path, data, ...rest) => {
    if (path.endsWith('s1.progress')) {
      entered.open()
      await resume.opened
    }
    await write(path, data, ...rest)
  })
  const first = spool.appendTracked('s1', call())
  await entered.opened
  expect(spool.pending('s1')).toEqual([])
  expect(spool.sessions()).toEqual([])
  const second = spool.appendTracked('s1', call('e2'))
  expect(await spool.appendTracked('s2', call('other'))).toBe(1)
  resume.open()
  expect(await Promise.all([first, second])).toEqual([1, 2])
  expect(spool.pending('s1').map((r) => r.eventId)).toEqual(['e1', 'e2'])
})

it('丢确认与重发保留回合、调用键、时间、正文，旧队列跳号或最后结尾不等于确认', async () => {
  const dir = await tempDir()
  await openSpool(dir)
  await writeFile(join(dir, 's1.jsonl'), '{"version":1,"next":23,"lastEnd":"earlier"}\n')
  const first = await openSpool(dir)
  expect(first.confirmed('s1')).toBe(0)
  expect(await first.appendTracked('s1', call())).toBe(23)
  const expected = { ...call(), sessionId: 's1', seq: 23 }
  const pending = async () =>
    (await openSpool(dir)).pending('s1').map((r) => ({ ...r, sessionId: 's1' }))
  const sent = await pending()
  expectRecovery([expected], ['edge'], 'sent', { pending: sent, processed: [], executions: 1 })
  expectRecovery([expected], ['both'], 'sent', {
    pending: await pending(),
    processed: sent,
    executions: 1,
  })
  const next = await openSpool(dir)
  await next.applyAck(ack(23), [23])
  expectRecovery([expected], ['center'], 'sent', {
    pending: await pending(),
    processed: sent,
    executions: 1,
  })
  const again = await openSpool(dir)
  expect(again.confirmed('s1')).toBe(23)
  expect(again.progress('s1', 't1')).toMatchObject([{ ...call(), seq: 23 }])
  expect(await again.appendTracked('s1', call('e2'))).toBe(24)
})

it('只存可靠概览和消息摘要，不存审批原文副本或未经核实的额外字段', async () => {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  await expect(
    spool.appendTracked('s1', {
      ...call(),
      rawInput: { command: 'excluded' },
    } as unknown as NewRecord),
  ).rejects.toMatchObject({ code: 'internal' })
  for (const [i, file] of [request(0), request(1), call('e3')].entries()) {
    await spool.appendTracked('s1', file)
    await spool.applyAck(ack(i + 1), [i + 1])
  }
  const data = await Promise.all(
    (await readdir(dir)).map((path) => readFile(join(dir, path), 'utf8')),
  )
  expect(data.join('')).not.toMatch(/excluded|ready|"request"|detail|"command":/)
  const again = await openSpool(dir)
  expect(again.progress('s1', 't1')).toMatchObject([
    { kind: 'agent_message', nativeId: 'm1' },
    { kind: 'approval_requested', approvalId: 'a1' },
    { kind: 'tool_call', body: { callKey: 'k1' } },
  ])
})

async function sample() {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  for (const i of [0, 1, 2]) await spool.appendTracked('s1', request(i))
  await spool.applyAck(ack(1), [1])
  return { spool, dir }
}
type Store = Awaited<ReturnType<typeof openSpool>>
function check(spool: Store, stage: keyof typeof receiptChecks, cancelled: string[]) {
  const { locations, ack, handled } = receiptChecks[stage]
  const expected = rejectedApproval.slice(0, locations.length)
  const processed = expected.filter((_, i) => locations[i] !== 'edge')
  const pending: RecoveryEvent[] = spool.pending('s1').map((record) => {
    const { at: time, ...fields } = record
    expect(time).toBe(at)
    return { ...fields, sessionId: 's1' }
  })
  expectRecovery(expected, locations, 'sent', { pending, processed, executions: 1 })
  expect(spool.confirmed('s1')).toBe(ack)
  expect(spool.rejections('s1').map((r) => r.seq)).toEqual(handled)
  expect(cancelled).toEqual(receiptChecks[stage].cancelled)
}
it('拒收处置写到一半空间耗尽，更大确认不能提前清队', async () => {
  const { spool, dir } = await sample()
  check(spool, 'stalled', [])
  await fillDiskMidWrite()
  const cancelled: string[] = []
  const cancel = (s: string, t: string, a: string) => {
    expect([s, t]).toEqual(['s1', 't1'])
    cancelled.push(a)
  }
  await expect(spool.applyAck(refused, [2], cancel)).rejects.toMatchObject(failure)
  await expect(spool.applyAck(ack(3), [3], cancel)).rejects.toMatchObject(failure)
  check(spool, 'blocked', cancelled)
  const again = await openSpool(dir)
  check(again, 'blocked', cancelled)
  await again.applyAck({ ...refused, ackedSeq: 3 }, [2, 3], cancel)
  await again.appendTracked('s1', request(3))
  await again.applyAck(ack(4), [4])
  check(await openSpool(dir), 'settled', cancelled)
})

it.each(['before cancel', 'after cancel', 'confirm', 'cleanup', 'end'] as const)(
  '拒收审批在 %s 时中止，再开两次不重复取消或结尾',
  async (step) => {
    const { spool, dir } = await sample()
    const cancelled: string[] = []
    let count = 0
    const write = files.writeWhole
    const spy = vi.spyOn(files, 'writeWhole').mockImplementation(async (path, data, ...rest) => {
      await write(path, data, ...rest)
      count++
      if ((step === 'confirm' && count === 2) || (step === 'cleanup' && count === 3))
        throw ioError('EIO')
    })
    const result = spool.applyAck({ ...refused, ackedSeq: 3 }, [2, 3], (s, t, a) => {
      expect([s, t, a]).toEqual(['s1', 't1', 'a1'])
      check(spool, 'saved', cancelled)
      if (step === 'before cancel') throw ioError('EIO')
      cancelled.push(a)
      if (step === 'after cancel') throw ioError('EIO')
    })
    if (step === 'end') {
      await result
      await spool.appendTracked('s1', request(3))
    } else await expect(result).rejects.toMatchObject(failure)
    spy.mockRestore()
    for (let i = 0; i < 2; i++) {
      const next = await openSpool(dir)
      expect(next.confirmed('s1')).toBe(3)
      if (next.lastEndedTurn('s1') !== 't1') await next.appendTracked('s1', request(3))
      expect(next.pending('s1')).toEqual([{ ...request(3), seq: 4 }])
      expect(next.rejections('s1')).toEqual(refused.rejected)
    }
    expect(cancelled).toEqual(step === 'before cancel' ? [] : ['a1'])
  },
)

it('拒收范围、关键记录和已存身份都须核实', async () => {
  const { spool, dir } = await sample()
  for (const [reply, batch] of [
    [ack(3), [2]],
    [ack(3), [3]],
    [{ ...ack(3), rejected: [{ seq: 1, reason: 'invalid_record' }] }, [2, 3]],
  ] as const)
    await expect(spool.applyAck(reply as RecordsAck, [...batch])).rejects.toMatchObject(failure)
  expect(spool.confirmed('s1')).toBe(1)
  await expect(spool.appendTracked('s1', { ...call('e2'), turnId: 't2' })).rejects.toMatchObject(
    failure,
  )
  await spool.appendTracked('s1', request(3))
  await expect(
    spool.applyAck({ ...ack(4), rejected: [{ seq: 4, reason: 'invalid_record' }] }, [2, 3, 4]),
  ).rejects.toMatchObject(failure)
  expect(spool.pending('s1')).toHaveLength(3)
  const next = await openSpool(dir)
  expect(() => next.assertReady('s1')).toThrow()
  await next.applyAck(ack(2), [2])
  expect(() => next.assertReady('s1')).toThrow()
  await next.applyAck(ack(4), [3, 4])
  expect(() => next.assertReady('s1')).not.toThrow()
})

it('单条正文、单条磁盘记录、待发和排队上限都要守住，为失效、缺口和结尾保留空间', async () => {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  const message = (id: number, size: number): NewRecord => ({
    ...base,
    eventId: 'm' + id,
    kind: 'agent_message',
    nativeId: 'm' + id,
    body: { text: 'x'.repeat(size) },
  })
  const MiB = 1024 * 1024
  await expect(spool.appendTracked('s1', message(0, MiB - 1))).rejects.toMatchObject({
    code: 'internal',
  })
  await expect(
    spool.appendTracked('s1', { ...message(0, 100), nativeId: 'a'.repeat(2 * MiB) } as NewRecord),
  ).rejects.toMatchObject({ code: 'internal' })
  for (let i = 1; i <= 15; i++) await spool.appendTracked('s1', message(i, MiB - 2))
  await expect(spool.appendTracked('s1', message(16, MiB - 2))).rejects.toMatchObject({
    code: 'spool_full',
  })
  const used = spool.pending('s1').reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)) + 1, 0)
  const answer: NewRecord = {
    ...base,
    kind: 'approval_resolved',
    eventId: 'answer',
    body: { outcome: 'answered', approvalId: 'a1', optionId: 'x'.repeat(600000) },
  }
  const size =
    16 * MiB -
    used -
    50 -
    Buffer.byteLength(JSON.stringify({ ...answer, seq: 17 })) -
    Buffer.byteLength(JSON.stringify({ ...message(16, 0), seq: 16 })) -
    2
  await spool.appendTracked('s1', message(16, size))
  await expect(spool.appendTracked('s1', answer)).rejects.toMatchObject({ code: 'spool_full' })
  await spool.appendTracked('s1', {
    ...base,
    kind: 'approval_resolved',
    eventId: 'expired',
    body: { approvalId: 'a1', outcome: 'expired' },
  })
  await spool.appendTracked('s1', {
    ...base,
    kind: 'tool_tracking',
    eventId: 'gap',
    body: { mode: 'incomplete' },
  })
  await spool.appendTracked('s1', request(3))
  const queued = await Promise.allSettled(
    Array.from({ length: 400 }, (_, i) => spool.appendTracked('s2', call('q' + i))),
  )
  expect(queued.some((r) => r.status === 'rejected')).toBe(true)
  expect(spool.pending('s2').map((r) => r.seq)).toEqual(
    Array.from({ length: spool.pendingCount() - 19 }, (_, i) => i + 1),
  )
}, 20_000)

it('新回合更新了恢复文件，旧回合未确认的内容仍受核对', async () => {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  await spool.appendTracked('s1', call())
  await spool.appendTracked('s1', request(3))
  await spool.appendTracked('s1', {
    kind: 'tool_tracking',
    turnId: 't2',
    at,
    eventId: 'e5',
    body: { mode: 'enabled' },
  })
  const intact = await openSpool(dir)
  expect(intact.damaged).toEqual([])
  expect(intact.pending('s1')).toHaveLength(3)
  expect(intact.progress('s1', 't2')).toHaveLength(1)
  const file = join(dir, 's1.jsonl')
  await writeFile(file, (await readFile(file, 'utf8')).replace('"k1"', '"k2"'))
  const broken = await openSpool(dir)
  expect(broken.damaged).toEqual(['s1'])
  expect(broken.pending('s1')).toEqual([])
})

it('进度压缩后旧回合迟到更新不会抹去新一轮，部分确认后再开两次', async () => {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  await spool.appendTracked('s1', call())
  await spool.appendTracked('s1', request(3))
  await spool.appendTracked('s1', {
    kind: 'tool_tracking',
    turnId: 't2',
    at,
    eventId: 'e5',
    body: { mode: 'enabled' },
  })
  await spool.appendTracked('s1', { ...call('late'), kind: 'tool_update' } as NewRecord)
  await spool.applyAck(ack(1), [1])
  const next = await openSpool(dir)
  await next.applyAck(ack(3), [2, 3])
  const again = await openSpool(dir)
  expect(again.pending('s1')).toMatchObject([{ turnId: 't1', eventId: 'late', seq: 4 }])
  expect(again.progress('s1', 't2')).toMatchObject([{ kind: 'tool_tracking', seq: 3 }])
})

it('旧回合的启用记录重放只返回原序号，不能轮换未完成的新进度', async () => {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  const start = {
    kind: 'tool_tracking',
    turnId: 't1',
    at,
    eventId: 'e11',
    body: { mode: 'enabled' },
  } as const
  await spool.appendTracked('s1', start)
  await spool.appendTracked('s1', request(3))
  await spool.appendTracked('s1', { ...start, turnId: 't2', eventId: 'e22' })
  await spool.appendTracked('s1', { ...call('c22'), turnId: 't2' })
  const next = await openSpool(dir)
  expect(await next.appendTracked('s1', start)).toBe(1)
  await expect(next.appendTracked('s1', { ...start, eventId: 'late' })).rejects.toMatchObject(
    failure,
  )
  await expect(next.appendTracked('s1', { ...start, turnId: 't3' })).rejects.toMatchObject(failure)
  const again = await openSpool(dir)
  expect(again.progress('s1', 't2')).toHaveLength(2)
  expect(again.pending('s1')).toHaveLength(4)
})

it('已确认的结尾以事务记录为准，队列头不能把其他回合写成结束', async () => {
  const dir = await tempDir()
  const spool = await openSpool(dir)
  await spool.appendTracked('s1', request(3))
  await spool.applyAck(ack(1), [1])
  const file = join(dir, 's1.jsonl')
  await writeFile(file, (await readFile(file, 'utf8')).replace('"t1"', '"t2"'))
  const next = await openSpool(dir)
  expect(next.lastEndedTurn('s1')).toBe('t1')
})

it('进程在写完换行后中止，恢复时须重新同步完整尾行和目录，才能提交进度', async () => {
  const dir = await tempDir()
  const path = join(dir, 's1.jsonl')
  const spool = await openSpool(dir)
  await spool.appendTracked('s1', call())
  const crash = vi.spyOn(files, 'appendAt').mockImplementationOnce(async (file, data) => {
    expect(file).toBe(path)
    await appendFile(file, data)
    throw ioError('EIO')
  })
  await expect(spool.appendTracked('s1', call('e2'))).rejects.toMatchObject(failure)
  crash.mockRestore()

  const prototype = await fileHandlePrototype()
  const queue = (await stat(path)).ino
  const parent = (await stat(dir)).ino
  const order: string[] = []
  const whole = files.writeWhole
  vi.spyOn(files, 'writeWhole').mockImplementation(async (file, data, ...rest) => {
    if (file.endsWith('s1.txn')) order.push('commit')
    await whole(file, data, ...rest)
    if (file === path) order.push('queue', 'dir')
  })
  for (const method of ['datasync', 'sync'] as const) {
    const original = prototype[method]
    vi.spyOn(prototype, method).mockImplementation(async function (this: typeof prototype) {
      await original.call(this)
      const { ino } = await this.stat()
      if (ino === queue) order.push('queue')
      if (ino === parent) order.push('dir')
    })
  }
  const reopened = await openSpool(dir)
  expect(reopened.pending('s1').map((r) => r.seq)).toEqual([1, 2])
  expect(order).toContain('commit')
  expect(order.slice(0, order.indexOf('commit'))).toContain('queue')
  expect(order.indexOf('dir', order.indexOf('queue'))).toBeGreaterThan(order.indexOf('queue'))
  expect(order.indexOf('dir', order.indexOf('queue'))).toBeLessThan(order.indexOf('commit'))
})

it('同序异内容须保持停机，不能无限重试', async () => {
  const dir = await tempDir()
  const path = join(dir, 's1.jsonl')
  const spool = await openSpool(dir)
  await spool.appendTracked('s1', call())
  const crash = vi.spyOn(files, 'appendAt').mockImplementationOnce(async (file, data) => {
    expect(file).toBe(path)
    await appendFile(file, data.replace('"k1"', '"k2"'))
    throw ioError('EIO')
  })
  await expect(spool.appendTracked('s1', call('e2'))).rejects.toMatchObject(failure)
  crash.mockRestore()
  const reopened = await openSpool(dir)
  expect(reopened.damaged).toEqual(['s1'])
  expect(reopened.pending('s1')).toHaveLength(0)
  expect(reopened.paused()).toEqual([])
})
