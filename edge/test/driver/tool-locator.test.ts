import type { SessionNotification } from '@agentclientprotocol/sdk'
import type { ToolRef } from '@nerveagents/protocol'
import { describe, expect, it, vi } from 'vitest'
import { Replay } from '../../src/driver/acp/reopen.js'
import {
  checkedItem,
  combineDirectory,
  historyTarget,
  ToolLocator,
} from '../../src/driver/acp/tool-locator.js'
import { Translator } from '../../src/driver/acp/translate.js'
import type { DriverEvent, ToolActivity } from '../../src/driver/types.js'
import { expectToolCase, toolCases, type ToolInput, type ToolObservation } from './tool-cases.js'

// 脚本只驱动通知、审批、目录和逐项读取。记录实际活动和实际读取，再由独立预期检验。
function run(input: ToolInput): ToolObservation {
  const actual: ToolObservation = {
    rows: [],
    messages: [],
    approvals: [],
    reads: [],
    visibleDetails: [],
  }
  const { threadId, before } = input
  const locator = new ToolLocator({
    threadId,
    executionId: 'execution',
    before,
    legacy: input.mode === 'legacy',
  })
  const live = new Translator()
  live.begin(locator.scope)
  const phases = [locator.scope]
  const rows = new Map<string, ToolActivity>()
  let text = ''
  function save(events: DriverEvent[]) {
    for (const event of events) {
      if (event.type === 'activity') rows.set(event.callKey, locator.observe(event))
      if (event.type === 'message_delta') text += event.text
      if (event.type === 'message_done') {
        actual.messages.push({ afterRows: rows.size, text })
        text = ''
      }
    }
  }
  function apply(changes: ToolActivity[]) {
    for (const row of changes) {
      expect(row.first).toBe(false)
      expect(rows.has(row.callKey)).toBe(true)
      rows.set(row.callKey, row)
    }
  }
  // 先保留等待边界确认的首条通知。审批的答复本身不触发切换。
  let waiting: SessionNotification['update'] | undefined
  function flush() {
    if (!waiting) return
    if (locator.awaitingPhase) locator.isolate()
    if (locator.scope.scopeId !== phases.at(-1)!.scopeId) {
      save(live.boundary())
      phases.push(locator.scope)
      live.begin(locator.scope)
    }
    if (locator.accept(waiting)) save(live.update(waiting))
    waiting = undefined
  }
  const plans = new Map<string, string>()
  for (const step of input.steps) {
    if ('at' in step && step.at === 'first') {
      apply(locator.check(step.at, combineDirectory(step.pages, true), step.exclusive))
      flush()
      continue
    }
    flush()
    if ('at' in step) {
      if (step.at === 'end') save(live.boundary())
      apply(locator.check(step.at, combineDirectory(step.pages, true), step.exclusive))
    } else if ('update' in step) {
      if (step.sessionId !== threadId) continue
      const u = step.update
      if (
        locator.awaitingPhase &&
        'toolCallId' in u &&
        ![...plans.values()].includes(u.toolCallId)
      ) {
        waiting = u
      } else if (locator.accept(u)) save(live.update(u))
    } else if ('request' in step) {
      const { events, plan, callKey } = live.approval(step.request)
      save(events)
      if (plan) plans.set(step.approvalId, step.request.toolCall.toolCallId)
      actual.approvals.push({
        approvalId: step.approvalId,
        decision: 'expired',
        ...(callKey && { callKey }),
      })
    } else if ('answer' in step) {
      const approval = actual.approvals.find((a) => a.approvalId === step.approvalId)!
      approval.decision = step.answer
      if (plans.has(approval.approvalId)) apply(locator.answer(approval.decision === 'approved'))
    } else {
      save(live.finishTools())
      actual.keysBeforeReplay = [...rows.keys()]
      const reader = new Translator()
      const replay = new Replay()
      let index = 0
      const begin = () => reader.begin({ ...phases[index]!, replayed: true }, [...rows.values()])
      begin()
      for (const note of step.replay) {
        if (note.sessionId !== threadId) continue
        const u = note.update
        if (u.sessionUpdate === 'user_message_chunk') replay.userChunk(u)
        for (const event of reader.update(u)) replay.add(event)
        if ('toolCallId' in u && [...plans.values()].includes(u.toolCallId) && phases[index + 1]) {
          for (const event of reader.boundary()) replay.add(event)
          index++
          begin()
        }
      }
      for (const event of reader.boundary()) replay.add(event)
      save(replay.finish())
    }
  }
  flush()
  save(live.boundary())
  expect(text).toBe('')
  for (const { callKey, summary, ref } of rows.values()) {
    actual.rows.push({ callKey, toolCallId: ref.itemId!, status: summary.status })
    if (!historyTarget(ref)) continue
    const address = {
      callKey,
      threadId: ref.threadId,
      turnId: ref.nativeTurnId,
      id: ref.itemId,
      type: ref.itemType,
    }
    actual.reads.push(address)
    const data = (input.history[address.turnId] ?? []).map(
      ({ threadId, turnId, deferred, ...item }) => ({
        threadId,
        turnId,
        item,
        outputDeferred: deferred ?? false,
      }),
    )
    const result = checkedItem(ref, { data })
    if (typeof result?.marker === 'string')
      actual.visibleDetails.push({ ...address, marker: result.marker })
  }
  return actual
}

it.each(toolCases)('逐项核对首次位置、重放、查询和放行 · $name', (sample) => {
  expectToolCase(sample, run(structuredClone(sample.input)))
})

const execution = { threadId: 'thread', executionId: 'run', before: 'old' }
const turn = { turns: ['one', 'old'], complete: true }
const next = { turns: ['two', 'one', 'old'], complete: true }
function open(locator: ToolLocator, id = 'item') {
  const translator = new Translator()
  translator.begin(locator.scope)
  const call = (command: string) =>
    translator
      .update({
        sessionUpdate: 'tool_call',
        toolCallId: id,
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command },
      })
      .filter((e) => e.type === 'activity')
  const done = () =>
    translator
      .update({
        sessionUpdate: 'tool_call_update',
        toolCallId: id,
        status: 'completed',
        rawOutput: { exit_code: 0 },
      })
      .filter((e) => e.type === 'activity')
  const row = locator.observe(call('first')[0]!)
  return { row, done, call }
}

describe('阶段核实', () => {
  it('运行中再次核实同一回合即可读，后续更新不降级，冲突先作废再更正', () => {
    const invalidate = vi.fn()
    const locator = new ToolLocator({ ...execution, invalidate })
    const { row, done, call } = open(locator)
    expect(locator.check('first', turn)).toStrictEqual([])
    expect(locator.scopes()).toStrictEqual([])
    const confirmed = locator.check('checkpoint', turn)[0]!
    expect(confirmed).toMatchObject({
      callKey: row.callKey,
      first: false,
      ref: { state: 'confirmed', bindingVersion: 2, nativeTurnId: 'one' },
    })
    expect(locator.scopes()).toStrictEqual([
      { threadId: 'thread', scopeId: locator.scope.scopeId, turnIds: ['one'] },
    ])
    const finished = done()[0]!
    expect(locator.observe(finished).ref).toStrictEqual(confirmed.ref)
    const [original, retry] = call('second')
    const conflict = locator.observe(original!)
    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ callKey: row.callKey, ref: confirmed.ref }),
    )
    expect(conflict.ref).toMatchObject({
      state: 'conflict',
      bindingVersion: 3,
      nativeTurnId: 'one',
    })
    expect(locator.observe(retry!).ref.state).toBe('conflict')
    expect(locator.observe(finished).ref).toStrictEqual(conflict.ref)
    expect(locator.check('end', turn)).toStrictEqual([])
  })

  it.each([
    undefined,
    { turns: ['other', 'old'], complete: true },
    next,
    { turns: ['one'], complete: true },
  ])('原先确认的阶段失去依据，不能沿用或倒推 · %o', (dir) => {
    const invalidate = vi.fn()
    const locator = new ToolLocator({ ...execution, invalidate })
    open(locator)
    const confirmed = locator.check('checkpoint', turn)[0]!
    expect(confirmed.ref.state).toBe('confirmed')
    const change = locator.check('end', dir)[0]!
    expect(historyTarget(change.ref)).toBe(false)
    expect(change.ref.bindingVersion).toBe(3)
    expect(invalidate).toHaveBeenCalledWith(confirmed)
    expect(locator.check('end', turn)).toStrictEqual([])
  })

  it('目录只确认核实时已有的调用，丢失独占以后不能重认领', () => {
    const locator = new ToolLocator(execution)
    open(locator)
    expect(locator.check('checkpoint', turn)).toHaveLength(1)
    const another = open(locator, 'another').row
    expect(another.ref.state).toBe('pending')
    const revoked = locator.check('checkpoint', turn, false)
    expect(revoked).toHaveLength(2)
    expect(revoked.some((row) => historyTarget(row.ref))).toBe(false)
    expect(locator.check('end', turn)).toStrictEqual([])
  })

  it('空白新会话可在末页核实，空页或查询失败不借给另一会话', () => {
    const locator = new ToolLocator({ ...execution, before: undefined })
    open(locator)
    expect(locator.check('first', { turns: [], complete: true })).toStrictEqual([])
    expect(locator.check('end', { turns: ['one'], complete: true })[0]?.ref.state).toBe('confirmed')
  })

  it('临时目录缺口可以重试，首次核实的编号一旦被替换便不能挪给其他回合', () => {
    const locator = new ToolLocator(execution)
    open(locator)
    expect(locator.check('first', undefined)).toStrictEqual([])
    expect(locator.check('first', turn)).toStrictEqual([])
    expect(locator.check('first', { turns: ['new', 'old'], complete: true })[0]?.ref.state).toBe(
      'conflict',
    )
    expect(locator.check('end', turn)).toStrictEqual([])
  })

  it('已批准但目录无新证据，同号不借旧行，其他编号保留无法定位的概览', () => {
    const locator = new ToolLocator(execution)
    open(locator)
    expect(locator.check('approval', turn)[0]?.ref.state).toBe('confirmed')
    const previous = locator.scope
    locator.answer(true)
    expect(locator.awaitingPhase).toBe(true)
    expect(locator.lower).toBe('one')
    locator.check('first', undefined)
    expect(locator.scope).toStrictEqual(previous)
    locator.isolate()
    expect(locator.awaitingPhase).toBe(false)
    expect(locator.lower).toBeNull()
    expect(locator.accept({ toolCallId: 'item' })).toBe(false)
    expect(locator.accept({ toolCallId: 'other' })).toBe(true)
    expect(open(locator, 'other').row.ref.state).toBe('unavailable')
    expect(locator.check('end', next)).toStrictEqual([])
    expect(locator.scopes()).toStrictEqual([
      { threadId: 'thread', scopeId: previous.scopeId, turnIds: ['one'] },
    ])
  })

  it('审批前存在的旧回合不能被另一阶段重用，核实实施阶段不撤销先前独立范围', () => {
    const locator = new ToolLocator(execution)
    open(locator)
    locator.check('approval', turn)
    const previous = locator.scope
    locator.answer(true)
    locator.check('first', next)
    expect(locator.awaitingPhase).toBe(false)
    expect(locator.scope.scopeId).not.toBe(previous.scopeId)
    expect(locator.scope.executionId).toBe(previous.executionId)
    expect(locator.lower).toBe('one')
    expect(locator.accept({ toolCallId: 'item' })).toBe(true)
    open(locator)
    locator.check('end', next)
    expect(locator.scopes()).toStrictEqual([
      { threadId: 'thread', scopeId: previous.scopeId, turnIds: ['one'] },
      { threadId: 'thread', scopeId: locator.scope.scopeId, turnIds: ['two'] },
    ])
  })

  it.each([
    { turns: ['one', 'old'], complete: false },
    { turns: ['one', 'old', 'one'], complete: true },
    { turns: ['not an id', 'old'], complete: true },
    { turns: ['old'], complete: true },
    { turns: [], complete: true },
    { turns: Array.from({ length: 201 }, (_, i) => (i === 1 ? 'old' : 'id_' + i)), complete: true },
  ])('可疑目录直接拒绝 · %o', (dir) => {
    const locator = new ToolLocator(execution)
    open(locator)
    expect(locator.check('end', dir)[0]?.ref.state).toBe('unavailable')
    expect(locator.scopes()).toStrictEqual([])
  })
})

describe('原生响应', () => {
  const ref: ToolRef = {
    driver: 'codex',
    format: 1,
    scopeId: 'scope',
    bindingVersion: 1,
    state: 'confirmed',
    threadId: 'thread',
    nativeTurnId: 'turn',
    itemId: 'item',
    itemType: 'commandExecution',
  }
  const entry = { turnId: 'turn', item: { id: 'item', type: 'commandExecution' } }
  it('原生条目可以没有会话号，只返回原条目的内容', () => {
    expect(checkedItem(ref, { data: [entry] })).toStrictEqual(entry.item)
  })
  it.each([
    { data: [entry], threadId: 'other' },
    { data: [{ ...entry, outputDeferred: 'false' }] },
    { data: [{ ...entry, item: { ...entry.item, outputDeferred: true } }] },
    { data: [{ ...entry, item: { ...entry.item, turnId: 'other' } }] },
    { data: [{ ...entry, item: { ...entry.item, threadId: 'other' } }] },
    { data: [{ ...entry, branchId: 'other' }] },
    { data: [{ item: entry.item }] },
    { data: [null] },
    { data: 'other' },
    null,
    {},
  ])('不接收归属错误或结构损坏的响应 · %o', (answer) => {
    expect(checkedItem(ref, answer)).toBeUndefined()
  })
  it.each(['pending', 'unavailable', 'conflict'] as const)(
    '即使有完整编号，%s 也禁止查询',
    (state) => {
      const changed = { ...ref, state }
      expect(historyTarget(changed)).toBe(false)
      expect(checkedItem(changed, { data: [entry] })).toBeUndefined()
    },
  )
})

describe('运行和历史分别核实', () => {
  it.each([
    { ...execution, legacy: true },
    { ...execution, before: null },
  ])('安全活动可回看运行片段，结束后明确未能定位 · %o', (input) => {
    const locator = new ToolLocator(input)
    const { row, done } = open(locator)
    expect(row.ref.state).toBe('pending')
    expect(row.summary.history).toBe('legacy' in input ? 'unsupported' : 'unknown')
    const updated = locator.observe(done()[0]!)
    expect(updated.ref).toMatchObject({ state: 'unavailable', bindingVersion: 2 })
    expect(locator.check('end', turn)).toStrictEqual([])
  })

  it('没有核实的条目类型，最终明确不能定位', () => {
    const locator = new ToolLocator(execution)
    const translator = new Translator()
    translator.begin(locator.scope)
    const [activity] = translator
      .update({
        sessionUpdate: 'tool_call',
        toolCallId: 'other',
        kind: 'other',
        status: 'in_progress',
      })
      .filter((e) => e.type === 'activity')
    locator.observe(activity!)
    expect(locator.check('end', turn)[0]?.ref.state).toBe('unavailable')
  })

  it('不把误传的会话编号放入可持久化范围', () => {
    const locator = new ToolLocator({ ...execution, threadId: 'bad/id' })
    open(locator)
    locator.check('end', turn)
    expect(locator.scopes()).toStrictEqual([])
  })

  it('第一份核实的证据消失后不得恢复到原编号', () => {
    const locator = new ToolLocator(execution)
    open(locator)
    locator.check('checkpoint', turn)
    expect(locator.check('checkpoint', { turns: ['old'], complete: true })[0]?.ref.state).toBe(
      'conflict',
    )
    expect(locator.check('end', turn)).toStrictEqual([])
  })
})

it('批准后目录失联，同号且输入已明确不同的后一次执行保留新行，不能把结果交给前一行', () => {
  const locator = new ToolLocator(execution)
  const translator = new Translator()
  const emit = (note: Record<string, unknown>) =>
    locator.accept(note)
      ? translator
          .update(note)
          .filter((e) => e.type === 'activity')
          .map((e) => locator.observe(e))
      : []
  const command = (raw: string) => ({
    sessionUpdate: 'tool_call',
    toolCallId: 'item',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { command: raw },
  })
  const finish = (exit_code: number) => ({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'item',
    status: exit_code ? 'failed' : 'completed',
    rawOutput: { exit_code },
  })
  translator.begin(locator.scope)
  emit(command('ONE'))
  emit(finish(0))
  const first = locator.check('approval', turn)[0]!
  locator.answer(true)
  locator.check('first', undefined)
  translator.boundary()
  locator.isolate()
  translator.begin(locator.scope)
  expect(emit(command('ONE'))).toStrictEqual([])
  const second = emit(command('TWO'))[0]!
  expect(second.ref.state).toBe('unavailable')
  expect(second.callKey).not.toBe(first.callKey)
  expect(emit(finish(7))[0]).toMatchObject({
    callKey: second.callKey,
    summary: { status: 'failed' },
  })
  expect(first.ref.state).toBe('confirmed')
  expect(first.summary.status).toBe('succeeded')
  expect(locator.check('end', next)).toStrictEqual([])
})

it.each(['first', 'checkpoint'] as const)('旧边界确实消失后又出现也不再认领 %s', (at) => {
  const locator = new ToolLocator(execution)
  open(locator)
  locator.check(at, { complete: true, turns: ['foreign'] })
  expect(locator.check('end', turn).some((row) => historyTarget(row.ref))).toBe(false)
  expect(locator.scopes()).toEqual([])
})
