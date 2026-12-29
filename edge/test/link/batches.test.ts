import { describe, expect, it } from 'vitest'
import type { DurableRecord } from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { toBatches } from '../../src/link/batches.js'

const MiB = 1024 * 1024
const envelope = { turnId: 't1', at: '2026-12-28T00:00:00.000Z' }

const message = (seq: number, text: string): DurableRecord => ({
  ...{ seq, ...envelope, kind: 'agent_message', nativeId: `m${seq}` },
  body: { text },
})

const approval = (seq: number, files: number, paths = 0): DurableRecord => ({
  ...{ seq, ...envelope, kind: 'approval_requested' },
  body: {
    ...{ approvalId: `a${seq}`, toolKind: 'edit', title: 'edit' },
    detail: {
      diffs: Array.from({ length: files }, (_, i) => ({
        path: `${i}`,
        oldText: null,
        newText: '',
      })),
      paths: Array.from({ length: paths }, (_, i) => `p${i}`),
    },
    options: [{ optionId: 'yes', kind: 'allow_once', label: 'Yes' }],
  },
})

/** 中心看到的消息：多少字节，所有列表一共多少项。会话编号用最长的 */
function weigh(records: DurableRecord[]) {
  const text = JSON.stringify({ type: 'records', sessionId: 's'.repeat(64), records })
  parseEdgeToCenter(text)
  let items = 0
  JSON.parse(text, function (this: unknown, _, value: unknown) {
    if (Array.isArray(this)) items++
    return value
  })
  return { bytes: Buffer.byteLength(text), items }
}

/** 分好的各批有几条。每批都合协议、不超过中心的上限，合起来还是原来的 */
function split(records: DurableRecord[]): number[] {
  const batches = toBatches(records)
  expect(batches.flat()).toEqual(records)
  for (const batch of batches) {
    const { bytes, items } = weigh(batch)
    expect(bytes).toBeLessThanOrEqual(4 * MiB)
    expect(items).toBeLessThanOrEqual(10_000)
  }
  return batches.map((batch) => batch.length)
}

const many = (count: number, make: (seq: number) => DurableRecord) =>
  Array.from({ length: count }, (_, i) => make(i + 1))

describe('splitting records into messages', () => {
  it('makes one of a few, and none of nothing', () => {
    expect(split(many(3, (seq) => message(seq, 'hello')))).toEqual([3])
    expect(toBatches([])).toEqual([])
  })

  it('takes at most 500 records', () => {
    expect(split(many(1001, (seq) => message(seq, 'x')))).toEqual([500, 500, 1])
  })

  it.each([
    ['letters', 'x'.repeat(MiB)],
    ['three bytes each', '字'.repeat(MiB / 3)],
    ['escapes', '\n'.repeat(MiB / 2)],
  ])('takes at most 4 MiB, the whole message counted: %s', (_, text) => {
    expect(split(many(7, (seq) => message(seq, text)))).toEqual([3, 3, 1])
  })

  it('fills a message up to the limit', () => {
    const rest = 4 * MiB - weigh([message(1, 'x'), message(2, 'x')]).bytes
    // 逗号每条都算了一个，所以最多差一个字节
    const pair = (excess: number) => [message(1, 'x'), message(2, 'x'.repeat(rest + excess))]
    expect(split(pair(0))).toEqual([2])
    expect(split(pair(2))).toEqual([1, 1])
  })

  it('takes at most 10,000 items, those of nested lists counted', () => {
    // 一条 1 + 1000 + 1000 + 1 项
    expect(split(many(12, (seq) => approval(seq, 1000, 1000)))).toEqual([4, 4, 4])
    expect(weigh([approval(1, 1000, 1000)]).items).toBe(2002)
  })

  it('counts the records themselves too', () => {
    const filler = many(100, (seq) => message(seq, 'x'))
    const room = 10_000 - 100 - 1 - 1
    expect(split([...filler, approval(101, room)])).toEqual([101])
    expect(split([...filler, approval(101, room + 1)])).toEqual([100, 1])
  })

  it('gives a large approval a message of its own', () => {
    const records = [message(1, 'x'), approval(2, 9998), message(3, 'x'), message(4, 'x')]
    expect(split(records)).toEqual([1, 1, 2])
  })
})
