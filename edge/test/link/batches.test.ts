import { describe, expect, it } from 'vitest'
import type { DurableRecord, EdgeToCenter, SeenCommand } from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { toBatches, toStates } from '../../src/link/batches.js'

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

/** 中心看到的消息：多少字节，所有列表一共多少项 */
function measure(m: EdgeToCenter) {
  const text = JSON.stringify(m)
  parseEdgeToCenter(text)
  let items = 0
  JSON.parse(text, function (this: unknown, _, value: unknown) {
    if (Array.isArray(this)) items++
    return value
  })
  return { bytes: Buffer.byteLength(text), items }
}

/** 会话编号用最长的 */
const weigh = (records: DurableRecord[]) =>
  measure({ type: 'records', sessionId: 's'.repeat(64), records })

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
    const confirmedSeq = Number.MAX_SAFE_INTEGER - 2
    const one = message(confirmedSeq + 1, 'x')
    const two = message(confirmedSeq + 2, 'x')
    const rest =
      4 * MiB -
      measure({
        type: 'records',
        sessionId: 's'.repeat(64),
        confirmedSeq,
        records: [one, two],
      }).bytes
    // 逗号每条都算了一个，所以最多差一个字节
    const pair = (excess: number) => [one, message(two.seq, 'x'.repeat(rest + excess))]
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

  it('一件就超过列表或帧上限，整批停止，不能跳过它继续推高确认号', () => {
    expect(() => toBatches([message(1, 'one'), approval(2, 9999), message(3, 'three')])).toThrow()
    expect(() => toBatches([message(1, 'x'.repeat(4 * MiB))])).toThrow()
  })

  it('gives a large approval a message of its own', () => {
    const records = [message(1, 'x'), approval(2, 9998), message(3, 'x'), message(4, 'x')]
    expect(split(records)).toEqual([1, 1, 2])
  })
})

describe('splitting the answer about the commands', () => {
  const ids = (count: number, prefix: string) =>
    Array.from({ length: count }, (_, i) => `${prefix}${i}`)
  const refused = (commandId: string, message = 'x'): SeenCommand => ({
    ...{ commandId, ok: false },
    error: { code: 'internal', message },
  })
  /** 带着 `choices` 个可选项的结果 */
  const offered = (commandId: string, choices: number): SeenCommand => ({
    ...{ commandId, ok: true },
    result: { options: { model: { choices: Array.from({ length: choices }, () => 1) } } },
  })

  /** 每条里各有几个：有结果的、正在做的、没见过的。合起来不多不少，次序不变 */
  function states(seen: SeenCommand[], running: string[], unseen: string[]) {
    const all = toStates(seen, running, unseen)
    expect(all.flatMap((m) => m.seen)).toEqual(seen)
    expect(all.flatMap((m) => m.running)).toEqual(running)
    expect(all.flatMap((m) => m.unseen)).toEqual(unseen)
    for (const m of all) {
      const { bytes, items } = measure(m)
      expect(bytes).toBeLessThanOrEqual(4 * MiB)
      expect(items).toBeLessThanOrEqual(10_000)
    }
    return all.map((m) => [m.seen.length, m.running.length, m.unseen.length])
  }

  it('makes one message, also when there is nothing to say', () => {
    expect(states([], [], [])).toEqual([[0, 0, 0]])
    expect(states([refused('c1'), refused('c2')], ['r1'], ['u1'])).toEqual([[2, 1, 1]])
  })

  it('has all that run in the first and all unseen in the last, when there is too much', () => {
    const seen = ids(5, 'c').map((id) => refused(id, 'x'.repeat(1.5 * MiB)))
    expect(states(seen, ids(3, 'r'), ids(4, 'u'))).toEqual([
      [2, 3, 0],
      [2, 0, 0],
      [1, 0, 4],
    ])
  })

  it('counts the items of nested lists', () => {
    const seen = ids(5, 'c').map((id) => offered(id, 4000))
    expect(states(seen, ids(1000, 'r'), ids(3000, 'u'))).toEqual([
      [2, 1000, 0],
      [2, 0, 0],
      [1, 0, 3000],
    ])
  })

  it('does not tear apart what belongs in one message', () => {
    expect(states([refused('c1')], ids(6000, 'r'), ids(6000, 'u'))).toEqual([
      [1, 6000, 0],
      [0, 0, 6000],
    ])
    expect(states([], ids(10_000, 'r'), ['u1'])).toEqual([
      [0, 10_000, 0],
      [0, 0, 1],
    ])
  })
})
