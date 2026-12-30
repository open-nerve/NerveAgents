import type { ToolSummary } from '@nerveagents/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverEvent, ToolActivity } from '../../src/driver/types.js'
import { EdgeError } from '../../src/errors.js'
import { Turn, RETRY_MS } from '../../src/session/turn.js'
import { openRunningTurns } from '../../src/store/running-turns.js'
import { openSpool, type NewRecord } from '../../src/store/spool.js'
import { cleanup, gate, tempDir } from '../store/helpers.js'
import { manualClock, stubDriver } from './helpers.js'

afterEach(cleanup)

const done = { type: 'turn_end', reason: 'completed' } as const
const call = (callKey: string, status: ToolSummary['status'] = 'running'): ToolActivity => ({
  type: 'activity',
  first: status === 'running',
  executionId: 'execution',
  callKey,
  summary: { action: 'run_command', status, runtime: 'unknown', history: 'unknown' },
  ref: {
    driver: 'codex',
    format: 1,
    state: 'unavailable',
    bindingVersion: 1,
    scopeId: 'scope',
    threadId: 'native-1',
    itemId: callKey,
    itemType: 'commandExecution',
  },
})
function pending(key: string) {
  const row = call(key)
  row.ref.state = 'pending'
  return row
}
function confirmed(key: string): ToolActivity {
  const row = pending(key)
  return {
    ...row,
    first: false,
    ref: { ...row.ref, state: 'confirmed', nativeTurnId: 'turn', bindingVersion: 2 },
    scope: { scopeId: 'scope', threadId: 'native-1', turnIds: ['turn'] },
  }
}
const ask = (
  id: string,
  callKey?: string,
): Extract<DriverEvent, { type: 'approval_requested' }> => ({
  type: 'approval_requested',
  approvalNativeId: id,
  ...(callKey && { callKey }),
  toolKind: 'execute',
  title: 'Continue?',
  detail: {},
  options: [
    { optionId: 'yes', kind: 'allow_once', label: 'Allow' },
    { optionId: 'no', kind: 'reject_once', label: 'Reject' },
  ],
})

async function setup(onAppend?: (r: NewRecord) => Promise<void> | void, tracked = true) {
  const clock = manualClock()
  const driver = await stubDriver(() => {}).open({ cwd: '/work' })
  driver.cancel = vi.fn()
  driver.answerApproval = vi.fn()
  const spool = await openSpool(await tempDir())
  const marks = await openRunningTurns(await tempDir())
  const remembered: ToolActivity[] = []
  const ended = vi.fn()
  const turn = new Turn(
    {
      clock,
      log: { warn() {}, info() {}, error() {} },
      runningTurns: marks,
      cancelGraceMs: 1000,
      live() {},
      closeAdapter() {},
      ended,
      remember: (row) => remembered.push(row),
      records: {
        async append(sessionId, record, lastSeq) {
          await onAppend?.(record)
          return spool.append(sessionId, record, lastSeq)
        },
      },
    },
    driver,
    {
      sessionId: 's1',
      turnId: 't1',
      text: 'go',
      options: {},
      agent: 'codex',
      cwd: '/work',
      nativeSessionId: driver.nativeSessionId,
      lastSeq: 0,
      ...(tracked && { trackTools: true }),
    },
    tracked ? 'execution' : undefined,
  )
  const records = () => spool.pending('s1')
  const say = () => {
    for (const text of ['part', ' two'])
      turn.handle({ type: 'message_delta', messageId: 'm1', text })
    turn.handle({ type: 'message_done', messageId: 'm1' })
  }
  const approval = (n = 0) =>
    vi.waitFor(() => {
      const request = records().filter((r) => r.kind === 'approval_requested')[n]
      expect(request).toBeDefined()
      return request!.body.approvalId
    })
  return { turn, driver, records, remembered, ended, say, approval, clock }
}

describe('tool records in one execution', () => {
  it('keeps the order of both calls, their results and the conclusion without progress noise', async () => {
    const { turn, records, say, remembered } = await setup()
    turn.handle(call('a'))
    turn.handle(call('b'))
    for (let i = 0; i < 1000; i++) turn.handle({ ...call('b'), first: false })
    turn.handle(call('b', 'failed'))
    say()
    turn.handle(call('a', 'succeeded'))
    turn.handle({ ...call('c'), executionId: 'older' })
    turn.handle({ ...call('c'), replayed: true })
    turn.handle({ ...call('a', 'failed'), late: true })
    turn.handle(done)
    await turn.settled
    expect(
      records().map((r) => [
        r.seq,
        r.kind,
        ...('callKey' in r.body && 'summary' in r.body
          ? [r.body.callKey, r.body.summary.status]
          : []),
      ]),
    ).toEqual([
      [1, 'tool_call', 'a', 'running'],
      [2, 'tool_call', 'b', 'running'],
      [3, 'tool_update', 'b', 'failed'],
      [4, 'agent_message'],
      [5, 'tool_update', 'a', 'succeeded'],
      [6, 'turn_end'],
    ])
    expect(records()[3]?.body).toEqual({ text: 'part two' })
    expect(records().every((r) => r.eventId)).toBe(true)
    expect(new Set(records().map((r) => r.eventId))).toHaveLength(6)
    expect(remembered.map((r) => [r.callKey, r.summary.status])).toEqual([
      ['a', 'running'],
      ['b', 'running'],
      ['b', 'failed'],
      ['a', 'succeeded'],
    ])
  })

  it('deduplicates scope evidence, ignores a stale snapshot and closes pending outcomes once', async () => {
    const { turn, records } = await setup()
    turn.handle(pending('a'))
    turn.handle(pending('b'))
    turn.handle(confirmed('a'))
    turn.handle(confirmed('b'))
    turn.handle(confirmed('a'))
    turn.handle({ ...pending('a'), first: false })
    turn.handle(pending('c'))
    turn.handle(done)
    await turn.settled
    expect(records().map((r) => r.kind)).toEqual([
      'tool_call',
      'tool_call',
      'tool_scope',
      'tool_update',
      'tool_update',
      'tool_call',
      'tool_update',
      'tool_update',
      'tool_update',
      'turn_end',
    ])
    expect(
      records()
        .slice(-4, -1)
        .map((r) => r.body),
    ).toMatchObject([
      {
        callKey: 'a',
        summary: { status: 'unknown' },
        ref: { state: 'confirmed', bindingVersion: 2 },
      },
      {
        callKey: 'b',
        summary: { status: 'unknown' },
        ref: { state: 'confirmed', bindingVersion: 2 },
      },
      {
        callKey: 'c',
        summary: { status: 'unknown' },
        ref: { state: 'unavailable', bindingVersion: 2 },
      },
    ])
  })

  it('links early answered cards to their later call once each, even across a conclusion', async () => {
    const { turn, records, say, approval } = await setup()
    turn.handle(ask('n1', 'a'))
    const first = await approval()
    await turn.answer(first, 'no')
    turn.handle(ask('n2', 'a'))
    const second = await approval(1)
    expect(first).not.toBe(second)
    say()
    turn.handle(call('a'))
    turn.handle(call('a'))
    turn.handle(ask('n3', 'a'))
    turn.handle(ask('n4'))
    await turn.answer(second, 'yes')
    turn.handle(done)
    await turn.settled
    expect(records().slice(0, 9)).toMatchObject([
      { kind: 'approval_requested', body: { approvalId: first, options: ask('n1').options } },
      { kind: 'approval_resolved', body: { approvalId: first, optionId: 'no' } },
      { kind: 'approval_requested', body: { approvalId: second } },
      { kind: 'agent_message' },
      { kind: 'tool_call', body: { callKey: 'a' } },
      { kind: 'approval_link', body: { approvalId: first, callKey: 'a' } },
      { kind: 'approval_link', body: { approvalId: second, callKey: 'a' } },
      { kind: 'approval_requested', callKey: 'a' },
      { kind: 'approval_requested' },
    ])
    for (const index of [0, 2, 8]) expect(records()[index]).not.toHaveProperty('callKey')
    expect(records()[7]!.body).not.toHaveProperty('callKey')
    expect(records().filter((r) => r.kind === 'approval_link')).toHaveLength(2)
    expect(
      records()
        .filter((r) => r.kind === 'tool_update')
        .map((r) => r.body.summary.status),
    ).toEqual(['unknown'])
  })

  it('leaves legacy approvals and tool progress outside tracking', async () => {
    const { turn, records, say } = await setup(undefined, false)
    turn.handle(call('a'))
    turn.handle(ask('n1', 'a'))
    say()
    turn.handle(done)
    await turn.settled
    expect(records().map((r) => r.kind)).toEqual([
      'approval_requested',
      'agent_message',
      'approval_resolved',
      'turn_end',
    ])
    for (const r of records()) {
      expect(r).not.toHaveProperty('eventId')
      expect(r).not.toHaveProperty('callKey')
    }
  })
})

describe('approval lifetime and plan boundaries', () => {
  it('flushes the original card and the complete verified snapshot before responding', async () => {
    const blocked = gate(),
      release = gate()
    const { turn, approval, driver, records } = await setup((r) => {
      if (r.kind === 'tool_update') {
        blocked.open()
        return release.opened
      }
    })
    turn.handle(pending('a'))
    turn.handle({ ...ask('plan'), plan: true })
    const id = await approval()
    driver.prepareApproval = vi.fn(async () => [confirmed('a')])
    const answer = turn.answer(id, 'yes')
    await Promise.race([blocked.opened, answer])
    expect(driver.answerApproval).not.toHaveBeenCalled()
    expect(records().map((r) => r.kind)).toEqual(['tool_call', 'approval_requested', 'tool_scope'])
    release.open()
    await answer
    expect(driver.answerApproval).toHaveBeenCalledWith('plan', 'yes')
    turn.handle(confirmed('a'))
    turn.handle(done)
    await turn.settled
    expect(records().map((r) => r.kind)).toEqual([
      'tool_call',
      'approval_requested',
      'tool_scope',
      'tool_update',
      'approval_resolved',
      'tool_update',
      'turn_end',
    ])
  })

  it.each(['withdraw', 'cancel', 'forced'])(
    'rechecks the original card after awaiting a plan snapshot: %s',
    async (action) => {
      const blocked = gate(),
        release = gate()
      const { turn, approval, driver, records } = await setup()
      turn.handle(pending('a'))
      turn.handle({ ...ask('plan'), plan: true })
      const id = await approval()
      driver.prepareApproval = vi.fn(async () => {
        blocked.open()
        await release.opened
        return [confirmed('a')]
      })
      const answer = turn.answer(id, 'yes')
      await Promise.race([blocked.opened, answer])
      if (action === 'withdraw')
        turn.handle({ type: 'approval_withdrawn', approvalNativeId: 'plan' })
      if (action === 'cancel') turn.cancel()
      if (action === 'forced') turn.forceEnd('interrupted')
      release.open()
      await expect(answer).rejects.toMatchObject({ code: 'approval_not_pending' })
      expect(driver.answerApproval).not.toHaveBeenCalled()
      turn.handle(done)
      await turn.settled
      expect(
        records()
          .filter((r) => r.kind === 'approval_resolved')
          .map((r) => r.body),
      ).toEqual([{ approvalId: id, outcome: 'expired' }])
      expect(records().some((r) => r.kind === 'tool_scope')).toBe(false)
    },
  )

  it('awaits a driver response once and discards its stale answer after withdrawal', async () => {
    const blocked = gate(),
      release = gate()
    const { turn, approval, driver, records } = await setup()
    turn.handle(ask('n1'))
    const id = await approval()
    driver.answerApproval = vi.fn(async () => {
      blocked.open()
      await release.opened
    })
    const answer = turn.answer(id, 'yes')
    await blocked.opened
    await expect(turn.answer(id, 'no')).rejects.toMatchObject({ code: 'approval_not_pending' })
    turn.handle({ type: 'approval_withdrawn', approvalNativeId: 'n1' })
    release.open()
    await expect(answer).rejects.toMatchObject({ code: 'approval_not_pending' })
    expect(driver.answerApproval).toHaveBeenCalledTimes(1)
    turn.handle(done)
    await turn.settled
    expect(
      records()
        .filter((r) => r.kind === 'approval_resolved')
        .map((r) => r.body),
    ).toEqual([{ approvalId: id, outcome: 'expired' }])
  })
})

describe('tracking failures', () => {
  it('retries the exact original record after uncertain storage, even for an approval', async () => {
    const attempts: NewRecord[] = []
    const { turn, driver, records, clock } = await setup((r) => {
      if (r.kind === 'approval_requested') {
        attempts.push(structuredClone(r))
        if (attempts.length === 1) throw new EdgeError('storage_error', 'fault')
      }
    })
    turn.handle(ask('n1', 'a'))
    await clock.untilArmed(RETRY_MS)
    expect(driver.cancel).toHaveBeenCalledTimes(1)
    turn.handle({ type: 'turn_end', reason: 'cancelled' })
    clock.advance(RETRY_MS)
    await turn.settled
    expect(attempts).toHaveLength(2)
    expect(attempts[0]?.eventId).toBeDefined()
    expect(attempts[1]).toEqual(attempts[0])
    expect(records().filter((r) => r.kind === 'approval_requested')).toHaveLength(1)
    expect(
      records()
        .filter((r) => r.kind === 'approval_resolved')
        .map((r) => r.body.outcome),
    ).toEqual(['expired'])
  })

  it('stops and marks a gap without persisting updates for a lost call', async () => {
    const { turn, driver, records } = await setup((r) => {
      if (r.kind === 'tool_call') throw new EdgeError('spool_full', 'fault')
    })
    turn.handle(call('a'))
    turn.handle(call('a', 'failed'))
    await vi.waitFor(() => expect(driver.cancel).toHaveBeenCalledTimes(1))
    turn.handle(done)
    await turn.settled
    expect(records().map((r) => r.kind)).toEqual(['tool_tracking', 'notice', 'turn_end'])
    expect(records()[0]?.body).toEqual({ mode: 'incomplete' })
    expect(records()[1]?.body).toMatchObject({ code: 'spool_full' })
  })

  it('trims the first ending before reservation, never after an uncertain write', async () => {
    const attempts: NewRecord[] = []
    const { turn, clock, ended, records } = await setup((r) => {
      if (r.kind === 'turn_end') {
        attempts.push(structuredClone(r))
        if (attempts.length === 1) throw new EdgeError('spool_full', 'fault')
        if (attempts.length === 2) throw new EdgeError('storage_error', 'fault')
      }
    })
    turn.handle({ ...done, message: 'extra' })
    await clock.untilArmed(RETRY_MS)
    expect(ended).not.toHaveBeenCalled()
    clock.advance(RETRY_MS)
    await turn.settled
    expect(ended).toHaveBeenCalledTimes(1)
    expect(attempts).toHaveLength(3)
    expect(attempts[1]?.body).toEqual({ reason: 'completed' })
    expect(attempts[2]).toEqual(attempts[1])
    expect(records().map((r) => r.kind)).toEqual(['turn_end'])
  })

  it('keeps the mark if an uncertain ending still fails at shutdown', async () => {
    const attempts: NewRecord[] = []
    const { turn, clock, ended } = await setup((r) => {
      if (r.kind === 'turn_end') {
        attempts.push(structuredClone(r))
        throw new EdgeError(attempts.length === 1 ? 'storage_error' : 'spool_full', 'fault')
      }
    })
    turn.handle({ ...done, message: 'extra' })
    await clock.untilArmed(RETRY_MS)
    turn.hurry()
    await turn.settled
    expect(ended).not.toHaveBeenCalled()
    expect(attempts).toHaveLength(2)
    expect(attempts[1]).toEqual(attempts[0])
  })

  it('retains the first 128 full calls but never exposes a late approval across a write gap', async () => {
    const release = gate()
    const { turn, driver, records } = await setup((r) =>
      r.kind === 'tool_call' ? release.opened : undefined,
    )
    for (let i = 0; i < 128; i++) {
      turn.handle(call('pair' + i))
      turn.handle(call('pair' + i, 'succeeded'))
    }
    expect(driver.cancel).not.toHaveBeenCalled()
    turn.handle(call('overflow'))
    turn.handle(ask('late', 'overflow'))
    turn.handle({ type: 'turn_end', reason: 'cancelled' })
    release.open()
    await turn.settled
    expect(driver.cancel).toHaveBeenCalledTimes(1)
    expect(driver.answerApproval).not.toHaveBeenCalled()
    const rows = records()
    expect(rows.slice(0, 256).map((r) => r.kind)).toEqual(
      Array.from({ length: 128 }, () => ['tool_call', 'tool_update']).flat(),
    )
    expect(rows.slice(256)).toMatchObject([
      { kind: 'tool_tracking', body: { mode: 'incomplete' } },
      { kind: 'notice' },
      { kind: 'turn_end', body: { reason: 'cancelled' } },
    ])
  })

  it('a count gap is scoped, does not stop work, and never masks a subsequent storage failure', async () => {
    const { turn, records, driver } = await setup()
    turn.handle({ type: 'tool_gap', executionId: 'older' })
    turn.handle(call('one'))
    turn.handle({ type: 'tool_gap', executionId: 'execution' })
    turn.handle({ type: 'tool_gap', executionId: 'execution' })
    turn.handle(call('one', 'succeeded'))
    expect(driver.cancel).not.toHaveBeenCalled()
    turn.recordingFailed()
    expect(driver.cancel).toHaveBeenCalledTimes(1)
    turn.handle({ type: 'turn_end', reason: 'cancelled' })
    await turn.settled
    expect(records().map((r) => r.kind)).toEqual([
      'tool_call',
      'tool_tracking',
      'tool_update',
      'notice',
      'turn_end',
    ])
  })

  it('bounds the write backlog and emits one durable gap before the ending', async () => {
    const release = gate()
    const { turn, driver, records } = await setup((r) =>
      r.kind === 'tool_call' ? release.opened : undefined,
    )
    for (let i = 0; i < 5000; i++) turn.handle({ ...call('key' + i, 'succeeded'), first: true })
    expect(driver.cancel).toHaveBeenCalledTimes(1)
    turn.handle(done)
    release.open()
    await turn.settled
    expect(records().filter((r) => r.kind === 'tool_call').length).toBeLessThanOrEqual(256)
    expect(
      records()
        .filter((r) => r.kind === 'tool_tracking')
        .map((r) => r.body),
    ).toEqual([{ mode: 'incomplete' }])
    expect(records().at(-1)?.kind).toBe('turn_end')
  })
})

describe('delivery and command identity', () => {
  it('associates a tracked answer with the exact command but never reuses it for expiry', async () => {
    const { turn, records, approval } = await setup()
    turn.handle(ask('n1'))
    turn.handle(ask('n2'))
    const id = await approval()
    await turn.answer(id, 'yes', 'cmd-1')
    turn.handle(done)
    await turn.settled
    const resolved = records().filter((r) => r.kind === 'approval_resolved')
    expect(resolved[0]).toMatchObject({
      eventId: 'cmd-1',
      body: { outcome: 'answered', approvalId: id },
    })
    expect(resolved[1]?.eventId).not.toBe('cmd-1')
    expect(resolved[1]?.body.outcome).toBe('expired')
  })

  it.each(['cancel', 'overflow'])(
    'does not repeat cancellation during deferred delivery: %s',
    async (kind) => {
      const { turn, driver, records } = await setup()
      driver.cancel()
      if (kind === 'cancel') turn.cancel(true)
      else turn.recordingFailed(true)
      turn.handle({ type: 'turn_end', reason: 'cancelled' })
      await turn.settled
      expect(driver.cancel).toHaveBeenCalledTimes(1)
      expect(records().filter((r) => r.kind === 'tool_tracking')).toHaveLength(
        kind === 'cancel' ? 0 : 1,
      )
    },
  )

  it('keeps the gap before an immediate synchronous cancellation response', async () => {
    const { turn, driver, records } = await setup()
    driver.cancel = () => turn.handle({ type: 'turn_end', reason: 'cancelled' })
    turn.recordingFailed()
    await turn.settled
    expect(records().map((r) => r.kind)).toEqual(['tool_tracking', 'notice', 'turn_end'])
  })

  it('fixes the first immutable summary before later events change object fields', async () => {
    const { turn, records } = await setup()
    const row = call('a')
    turn.handle(row)
    row.first = false
    row.summary.status = 'succeeded'
    turn.handle(row)
    turn.handle(done)
    await turn.settled
    expect(
      records()
        .filter((r) => r.kind === 'tool_call' || r.kind === 'tool_update')
        .map((r) => r.body.summary.status),
    ).toEqual(['running', 'succeeded'])
  })

  it('flushes calls arriving while the original plan snapshot is being written', async () => {
    const blocked = gate(),
      release = gate(),
      arrived = gate(),
      resume = gate()
    const { turn, approval, driver } = await setup((r) => {
      if (r.kind === 'tool_scope') {
        blocked.open()
        return release.opened
      }
      if (r.kind === 'tool_call' && r.body.callKey === 'b') {
        arrived.open()
        return resume.opened
      }
    })
    turn.handle(pending('a'))
    turn.handle({ ...ask('plan'), plan: true })
    const id = await approval()
    driver.prepareApproval = async () => [confirmed('a')]
    const answer = turn.answer(id, 'yes')
    await blocked.opened
    turn.handle(call('b'))
    release.open()
    await arrived.opened
    expect(driver.answerApproval).not.toHaveBeenCalled()
    resume.open()
    await answer
    expect(driver.answerApproval).toHaveBeenCalledTimes(1)
    turn.handle(done)
    await turn.settled
  })
})

it('即使缺口之后提示也不能入队，仍然只标一次缺口并保存结尾', async () => {
  let notices = 0
  const { turn, records, ended } = await setup((r) => {
    if (r.kind === 'notice') {
      notices++
      if (notices < 3) throw new EdgeError('spool_full', 'fault')
    }
    if (r.kind === 'tool_call') throw new EdgeError('spool_full', 'fault')
  })
  turn.handle(call('a'))
  turn.handle(done)
  await turn.settled
  expect(notices).toBe(1)
  expect(records().map((r) => r.kind)).toEqual(['tool_tracking', 'turn_end'])
  expect(ended).toHaveBeenCalledOnce()
})

it('复查：已答复经批准但临时满盘，不可按过期收尾', async () => {
  let first = true
  const { turn, records, approval, driver, clock } = await setup((r) => {
    if (first && r.kind === 'approval_resolved') {
      first = false
      throw new EdgeError('spool_full', 'test')
    }
  })
  turn.handle(ask('n1'))
  const id = await approval()
  const replied = vi.fn()
  const answer = turn.answer(id, 'yes', 'cmd_1').then(replied)
  await clock.untilArmed(RETRY_MS)
  expect(driver.answerApproval).toHaveBeenCalledOnce()
  expect(replied).not.toHaveBeenCalled()
  turn.handle(done)
  clock.advance(RETRY_MS)
  await answer
  expect(replied).toHaveBeenCalledOnce()
  await turn.settled
  expect(records().filter((r) => r.kind === 'approval_resolved')).toMatchObject([
    { body: { outcome: 'answered', approvalId: id }, eventId: 'cmd_1' },
  ])
})
