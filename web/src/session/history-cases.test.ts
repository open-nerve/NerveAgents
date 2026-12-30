import { act, renderHook } from '@testing-library/react'
import type { CenterToWeb, Session } from '@nerveagents/protocol'
import { expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { createLiveSocket } from '../api/ws.js'
import { historyInput } from './history-cases.js'
import { Timeline } from './timeline.js'
import { useActions } from './useActions.js'

// 用首版能接收的卡、推送和答复检查同一批事件。新版的段和修订号由独立驱动提供。
it.each(['先收到旧页', '后收到旧页'])('%s时只有被答复的原卡变为终态', (order) => {
  const { cards } = structuredClone(historyInput)
  const timeline = new Timeline()
  if (order === '先收到旧页') timeline.add(cards)
  timeline.answer(109, { status: 'answered', optionId: 'yes' })
  timeline.add([cards[2]!, ...cards])
  timeline.answer(109, { status: 'pending' })
  expect(
    timeline.records.map((row) => {
      if (row.kind !== 'approval') throw new Error('应为原审批卡')
      return [row.id, row.body.approvalId, row.body.state]
    }),
  ).toEqual([
    [12, 'earlier', { status: 'answered', optionId: 'no' }],
    [13, 'first', { status: 'pending' }],
    [109, 'target', { status: 'answered', optionId: 'yes' }],
  ])
})

it('指定卡的指令完成后仍占用，断线保留草稿，原卡终态才结束等待', async () => {
  const { cards, draft, answers } = structuredClone(historyInput)
  const { at, turnId } = cards[0]!
  const session: Session = {
    id: 's',
    projectId: 'p',
    agent: 'codex',
    title: null,
    chosenOptions: {},
    options: null,
    createdAt: at,
    updatedAt: at,
    currentTurn: {
      id: turnId,
      index: 1,
      status: 'awaiting_approval',
      startedAt: at,
      endedAt: null,
    },
  }
  const wires: EventTarget[] = []
  class Wire extends EventTarget {
    constructor() {
      super()
      wires.push(this)
    }
    close() {}
  }
  vi.stubGlobal('WebSocket', Wire)
  const post = vi.spyOn(api, 'request').mockResolvedValue({ commandId: 'c' })
  const socket = createLiveSocket({ onUnauthorized: vi.fn(), onReconnected: vi.fn() })
  const stop = socket.start()
  try {
    const wire = wires[0]!
    wire.dispatchEvent(new Event('open'))
    const timeline = new Timeline()
    timeline.add(cards)
    const hook = renderHook(() =>
      useActions({
        session,
        socket,
        online: socket.getStatus() === 'online',
        records: timeline.records,
        refresh: vi.fn(),
        applyOptions: vi.fn(),
      }),
    )
    await act(async () => {
      hook.result.current.setDraft(draft)
      for (const { approvalId, optionId } of answers)
        hook.result.current.answer(approvalId, optionId)
    })
    expect(post).toHaveBeenCalledExactlyOnceWith(
      'POST',
      '/sessions/s/approvals/target/answer',
      { optionId: 'yes' },
      expect.objectContaining({ idempotent: true }),
    )
    const done: CenterToWeb = {
      type: 'command',
      command: { id: 'c', sessionId: 's', kind: 'answer_approval', status: 'done' },
    }
    act(() => {
      wire.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(done) }))
      wire.dispatchEvent(new Event('close'))
    })
    expect([...hook.result.current.waiting]).toEqual(['target'])
    expect(hook.result.current.draft).toBe('待发送')
    timeline.answer(109, { status: 'answered', optionId: 'yes' })
    timeline.add(cards)
    hook.rerender()
    expect([...hook.result.current.waiting]).toEqual([])
    expect(hook.result.current.draft).toBe('待发送')
  } finally {
    stop()
  }
})
