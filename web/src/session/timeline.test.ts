import type { ApprovalTimelineRecord, TimelineRecord } from '@nerveagents/protocol'
import { describe, expect, it } from 'vitest'
import { Timeline } from './timeline.js'

const base = { turnId: 't', at: '2026-11-01T01:10:20.000Z' }
const message = (id: number): TimelineRecord => ({
  ...base,
  id,
  kind: 'user_message',
  body: { text: 'hello' },
})
const approval = (
  id: number,
  status: 'pending' | 'expired' | 'answered' = 'pending',
): ApprovalTimelineRecord => ({
  ...base,
  id,
  kind: 'approval',
  body: {
    approvalId: 'a' + id,
    toolKind: 'run',
    title: 'Review',
    detail: {},
    options: [],
    state: { status },
  },
})

describe('timeline', () => {
  it('sorts nonconsecutive ids and keeps exactly one copy of repeated pushes and pages', () => {
    const view = new Timeline()
    view.add([message(21), message(4), message(21)])
    const before = view.records
    view.add([message(7)])
    view.add([message(1), message(4), message(6), message(7)])
    view.add([message(35)])
    expect(view.records.map((r) => r.id)).toEqual([1, 4, 6, 7, 21, 35])
    expect(before.map((r) => r.id)).toEqual([4, 21])
    const same = view.records
    view.add([message(7)])
    expect(view.records).toBe(same)
  })
  it('applies an answer received before the record to that record alone', () => {
    const view = new Timeline()
    view.answer(4, { status: 'answered', optionId: 'no' })
    view.add([approval(3), approval(4)])
    expect(view.records[1]).toMatchObject({
      body: { state: { status: 'answered', optionId: 'no' } },
    })
    expect(view.records[0]).toEqual(approval(3))
  })
  it.each(['answered', 'expired'] as const)(
    'keeps %s even when an old page or event arrives and does not mutate input',
    (status) => {
      const view = new Timeline()
      const initial = approval(8)
      view.add([initial])
      const snapshot = view.records
      view.answer(8, { status })
      view.answer(8, { status: 'pending' })
      view.add([approval(8)])
      expect(initial).toEqual(approval(8))
      expect(snapshot).toEqual([initial])
      expect(view.records).toEqual([approval(8, status)])
    },
  )
  it('updates an existing approval from HTTP and resumes before the oldest known pending record', () => {
    const view = new Timeline()
    view.add([approval(11), message(19), approval(1), approval(4), approval(14)])
    expect(view.after(19)).toBe(0)
    view.add([approval(1, 'answered')])
    expect(view.after(19)).toBe(3)
    view.add([approval(4, 'expired')])
    expect(view.after(19)).toBe(10)
    expect(view.after(7)).toBe(7)
    view.add([approval(11, 'answered'), approval(14, 'expired')])
    expect(view.after(19)).toBe(19)
  })
  it('does not advance the recovery cursor past possible gaps in pushed ids', () => {
    const view = new Timeline()
    view.add([message(4), message(6), message(22)])
    expect(view.after(4)).toBe(4)
    view.add([message(5)])
    expect(view.after(4)).toBe(6)
  })
})
