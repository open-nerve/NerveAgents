// 故障精确打在实际程序之间。ACP 与原生目录用可控替身，中心、打包的 Edge、数据库均执行真实路径。
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import type { ToolRow } from '@nerveagents/protocol'
import { gate, NEVER, say, stateDir } from '../../edge/test/edge-helpers.js'
import type { Step } from '../../edge/test/fake-agent/scenario.js'
import { patient } from '../helpers/api.js'
import { checkPrivacy, diskClean } from '../helpers/tool-privacy.js'
import { scene, work, type Stack } from '../helpers/stack.js'

// 首行允许进入概览，后续行只能从原生历史读取。两处使用不同标记，分别核对。
const input = (which: string) => 'printf ' + which + '\nfixture-input-' + which
const command = (which: string, id = which): Step => ({
  do: 'tool',
  id,
  kind: 'execute',
  titles: ['fixture-title'],
  wire: {
    toolCallId: 'item',
    status: 'completed',
    rawInput: { command: input(which) },
    rawOutput: { exit_code: 0, aggregatedOutput: 'fixture-output-' + which },
  },
})
const plan: Step = {
  do: 'permission',
  title: 'fixture-approval',
  wireAround: {
    toolCall: {
      toolCallId: 'plan-review:test',
      kind: 'switch_mode',
      title: 'fixture-approval',
      status: 'pending',
    },
    options: [
      { kind: 'allow_once', optionId: 'implement_plan', name: 'Go' },
      { kind: 'reject_once', optionId: 'revise_plan', name: 'Revise' },
    ],
  },
}

async function group(s: Stack, id: string, turnId: string) {
  const page = await s.api.history(id)
  const segments = page.records.filter((r) => r.turnId === turnId && r.kind === 'segment')
  if (segments.length !== 1 || segments[0]?.kind !== 'segment')
    throw new Error('expected a single segment')
  const segment = segments[0]
  const { records, segment: current } = await s.api.members(id, segment.recordId, page.epoch)
  const calls = records.filter((r) => r.kind === 'tool_call')
  const cards = records.filter((r) => r.kind === 'approval')
  return { calls, cards, stats: current.body, epoch: page.epoch }
}

const detail = (s: Stack, id: string, epoch: string, row: ToolRow) =>
  s.api.detail(id, row.body.callKey, epoch)
async function checkHistory(s: Stack, id: string, epoch: string, row: ToolRow, name: string) {
  // 刚重连时认证先于驱动探测。等网页真正看到能力后再点击一次。
  await vi.waitFor(async () => {
    const machine = await s.api.machineView(s.machineId)
    expect(
      machine.toolReaders?.some((c) => c.kind === 'command' && c.history === 'input_output'),
    ).toBe(true)
  }, patient)
  const answer = await detail(s, id, epoch, row)
  expect(answer.reason).toBeUndefined()
  expect(answer.ok).toBe(true)
  expect(answer.detail?.source).toBe('history')
  const fields = answer.detail?.blocks
  expect(
    fields?.some((b) => b.kind === 'command' && b.text === input(name)),
    'command origin',
  ).toBe(true)
  expect(
    fields?.some((b) => b.kind === 'output' && b.text === 'fixture-output-' + name),
    'result origin',
  ).toBe(true)
}

for (const mode of ['before', 'execute', 'revise', 'hidden'] as const)
  scene(
    'F01 计划审批与重号阶段中止 ' + mode,
    {
      nativeReader: true,
      scenario: { turns: [[command('first'), plan, gate('execute'), command('second'), NEVER]] },
    },
    async (s) => {
      const execute = mode === 'execute' || mode === 'hidden'
      if (mode === 'hidden') await s.open('hidden')
      const { id } = await s.newSession()
      const { turnId, commandId } = await s.api.prompt(id, '检查计划')
      await s.api.settled(commandId)
      const card = await s.api.recorded(id, 'approval', turnId)
      const { calls: initial } = await group(s, id, turnId)
      expect(initial.length).toBe(1)
      expect(initial[0]?.body.summary.preview).toBe('printf first…')
      if (mode !== 'before') {
        const answer = await s.api.answer(
          id,
          card.body.approvalId,
          execute ? 'implement_plan' : 'revise_plan',
        )
        expect((await s.api.settled(answer.commandId)).status).toBe('done')
      }
      if (execute) {
        s.link.cut()
        await s.open('execute')
        await vi.waitFor(async () => {
          expect((await spool(s, id, '.jsonl')).includes('tool_call')).toBe(true)
          await diskClean(s, true)
        }, patient)
        s.link.restore()
        await vi.waitFor(async () => {
          const { calls } = await group(s, id, turnId)
          expect(calls.length).toBe(2)
          if (mode === 'execute')
            expect(calls.map((r) => r.body.availability)).toEqual(['available', 'available'])
        }, patient)
      }
      await s.killEdge()
      await diskClean(s, true)
      await s.startEdge()
      await s.api.until(s.machineId, 'online')
      expect((await s.api.ended(id, turnId)).reason).toBe('interrupted')
      const { calls, cards, stats, epoch } = await group(s, id, turnId)
      const n = execute ? 2 : 1
      expect(stats).toMatchObject({
        calls: n,
        succeeded: n,
        approvals: 1,
        pending: 0,
        approved: execute ? 1 : 0,
        refused: mode === 'revise' ? 1 : 0,
        expired: mode === 'before' ? 1 : 0,
      })
      expect(calls[0]?.recordId).toBe(initial[0]?.recordId)
      expect(calls[0]?.body.callKey).toBe(initial[0]?.body.callKey)
      expect(calls.length).toBe(n)
      expect(calls.map((r) => r.body.summary.preview)).toEqual(
        execute ? ['printf first…', 'printf second…'] : ['printf first…'],
      )
      expect(new Set(calls.map((r) => r.body.callKey)).size).toBe(n)
      expect(cards.map((r) => r.body.approvalId)).toEqual([card.body.approvalId])
      expect(cards[0]?.call).toBeUndefined()
      expect(s.link.passed('center', 'tool_detail_read')).toHaveLength(0)
      if (mode === 'execute') {
        await checkHistory(s, id, epoch, calls[0]!, 'first')
        await checkHistory(s, id, epoch, calls[1]!, 'second')
      } else if (mode === 'hidden') {
        expect(calls[1]?.body.availability).not.toBe('available')
        const result = await detail(s, id, epoch, calls[1]!)
        expect(result.ok).toBe(false)
        expect(result.detail).toBeUndefined()
        expect(s.link.passed('center', 'tool_detail_read').length).toBe(0)
      } else if (calls[0]?.body.availability === 'available') {
        await checkHistory(s, id, epoch, calls[0]!, 'first')
      } else {
        const result = await detail(s, id, epoch, calls[0]!)
        expect(result.ok).toBe(false)
        expect(result.detail).toBeUndefined()
        expect(s.link.passed('center', 'tool_detail_read').length).toBe(0)
      }
      await drained(s, id)
      await checkPrivacy(s, 'approved')
    },
  )

scene(
  'F02 同一原生回合再次执行同号，保留原位并撤回在途查询',
  {
    nativeReader: true,
    scenario: { turns: [[command('first'), gate('again'), command('second')]] },
  },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '检查同号')
    const first = await vi.waitFor(async () => {
      const snapshot = await group(s, id, turnId)
      expect(snapshot.calls.map((r) => r.body.availability)).toEqual(['available'])
      return snapshot
    }, patient)
    const row = first.calls[0]!
    expect(row.body.summary.preview).toBe('printf first…')
    await checkHistory(s, id, first.epoch, row, 'first')
    await s.open('block')
    const pending = detail(s, id, first.epoch, row)
    await vi.waitFor(
      async () =>
        expect(Number(await readFile(join(s.agent.dir, 'reading'), 'utf8'))).toBeGreaterThan(0),
      patient,
    )
    const reader = Number(await readFile(join(s.agent.dir, 'reading'), 'utf8'))
    await s.open('again')
    expect((await s.api.ended(id, turnId)).reason).toBe('completed')
    const failed = await pending
    await vi.waitFor(() => expect(existsSync('/proc/' + reader)).toBe(false), patient)
    expect(failed.ok).toBe(false)
    // Edge 先撤回会得到旧引用，中心先收到冲突则明确说同号。超时或断线均不算通过。
    expect(['stale', 'ambiguous']).toContain(failed.reason)
    expect(failed.detail).toBeUndefined()
    const { calls, stats, epoch } = await group(s, id, turnId)
    expect(stats).toMatchObject({ calls: 2, succeeded: 2, approvals: 0 })
    expect(await s.sql<number>('SELECT count(*) FROM turn WHERE tool_incomplete')).toEqual([0])
    expect(calls[0]?.recordId).toBe(row.recordId)
    expect(calls[0]?.body.callKey).toBe(row.body.callKey)
    expect(calls[1]?.body.callKey).not.toBe(row.body.callKey)
    expect(calls.map((r) => r.body.availability)).toEqual(['ambiguous', 'ambiguous'])
    expect(calls.map((r) => r.body.summary.preview)).toEqual(['printf first…', 'printf second…'])
    expect((s.written() + s.link.trace() + s.report()).includes('printf first')).toBe(false)
    for (const call of calls) {
      const refused = await detail(s, id, epoch, call)
      expect(refused.reason).toBe('ambiguous')
      expect(refused.detail).toBeUndefined()
    }
    expect(s.link.passed('center', 'tool_detail_read')).toHaveLength(2)
    await drained(s, id)
    await checkPrivacy(s, 'command')
    expect(await readFile(join(s.agent.dir, 'reads'), 'utf8')).toBe('first\nfirst\n')
  },
)

const running = (id: string): Step => ({
  do: 'tool',
  id,
  kind: 'execute',
  titles: ['fixture-title'],
  wire: { rawInput: { command: 'runner --password fixture-input --check' } },
})
const exit = (id: string, code: number): Step => ({
  do: 'tool',
  kind: 'execute',
  id,
  titles: [],
  wire: {
    status: 'failed',
    _meta: { terminal_exit: { terminal_id: id, exit_code: code, signal: null } },
  },
})
const failures: Step[] = [
  running('err'),
  exit('err', 7),
  {
    do: 'tool',
    id: 'mcp',
    kind: 'other',
    titles: ['fixture-title'],
    wire: {
      status: 'failed',
      rawInput: { server: 'fixture', tool: 'call' },
      rawOutput: { error: { message: 'fixture-error' } },
    },
  },
]

for (const finish of ['cancel', 'kill', 'late'] as const)
  scene(
    'F03 真实失败、强停与迟到补正 ' + finish,
    {
      scenario: {
        turns: [
          [
            ...failures,
            { do: 'ignore_cancel' },
            running('pending'),
            gate('go'),
            ...(finish === 'cancel' ? [exit('pending', -1)] : []),
            ...(finish === 'late'
              ? [{ do: 'after_turn' as const, steps: [gate('late'), exit('pending', 7)] }]
              : []),
            ...(finish === 'kill' ? [NEVER] : []),
          ],
          [
            { do: 'tool', id: 'other', kind: 'execute', titles: ['stable'], status: 'completed' },
            gate('continue'),
          ],
        ],
      },
    },
    async (s) => {
      const { id } = await s.newSession()
      const { turnId, commandId } = await s.api.prompt(id, '检查退出状态')
      await s.api.settled(commandId)
      const original = await vi.waitFor(async () => {
        const before = await group(s, id, turnId)
        expect(before.calls.map((r) => r.body.summary.status)).toEqual([
          'failed',
          'failed',
          'running',
        ])
        expect(before.calls.map((r) => r.body.summary.preview)).toEqual([
          'runner --password *** --check',
          'fixture: call',
          'runner --password *** --check',
        ])
        return before
      }, patient)
      if (finish === 'kill') {
        await s.killEdge()
        await s.startEdge()
      } else {
        if (finish === 'cancel') {
          const command = await s.api.cancel(id, turnId)
          await vi.waitFor(
            async () =>
              expect((await s.agent.log()).some((e) => e.method === 'session/cancel')).toBe(true),
            patient,
          )
          expect((await s.api.settled(command.commandId)).status).toBe('done')
        }
        await s.open('go')
      }
      await s.api.ended(id, turnId)
      const here = (r: ToolRow) => [r.recordId, r.segmentId, r.body.callKey, r.body.summary.preview]
      const after = await group(s, id, turnId)
      expect(after.calls.map(here)).toEqual(original.calls.map(here))
      expect(after.calls.map((r) => r.body.summary.status)).toEqual([
        'failed',
        'failed',
        finish === 'cancel' ? 'cancelled' : 'unknown',
      ])
      expect(after.stats).toMatchObject({
        calls: 3,
        failed: 2,
        cancelled: finish === 'cancel' ? 1 : 0,
        unknown: finish === 'cancel' ? 0 : 1,
      })
      if (finish !== 'late') {
        await drained(s, id)
        await checkPrivacy(s, 'failure')
        return
      }
      const next = await s.api.prompt(id, '继续检查')
      await s.api.settled(next.commandId)
      const stable = await vi.waitFor(async () => {
        const current = await group(s, id, next.turnId)
        expect(current.calls.map((r) => r.body.summary.status)).toEqual(['succeeded'])
        return current
      }, patient)
      await s.open('late')
      await vi.waitFor(async () => {
        const updated = await group(s, id, turnId)
        expect(updated.calls.map(here)).toEqual(original.calls.map(here))
        expect(updated.calls.map((r) => r.body.summary.status)).toEqual([
          'failed',
          'failed',
          'failed',
        ])
        expect(updated.stats).toEqual({ ...after.stats, unknown: 0, failed: 3 })
      }, patient)
      const current = await group(s, id, next.turnId)
      expect(current.calls.map(here)).toEqual(stable.calls.map(here))
      expect(current.stats).toEqual(stable.stats)
      await s.open('continue')
      expect((await s.api.ended(id, next.turnId)).reason).toBe('completed')
      await drained(s, id)
      await checkPrivacy(s, 'failure')
    },
  )

const text = '继续检查相同内容'
const checkSent = async (s: Stack, count: number) => {
  const sent = (await s.agent.log()).filter(
    (e) => e.kind === 'request' && e.method === 'session/prompt',
  )
  expect(sent.length).toBe(count)
}
const binding = (s: Stack) => s.sql<string>('SELECT to_json(native_session_id) FROM session')

scene(
  'F04 同文派活前后中止、旧回执迟到、恢复时磁盘已满',
  {
    scenario: {
      turns: [
        [say('previous', '旧正文'), work('before')],
        [say('recent', '新正文'), work('after'), NEVER],
        [say('other', '后续')],
      ],
    },
    warnings: ['turn not recovered: undefined'],
  },
  async (s) => {
    const { id } = await s.newSession()
    const old = await s.api.prompt(id, text)
    expect((await s.api.finished(id, old)).reason).toBe('completed')
    const before = await binding(s)
    expect(typeof before[0]).toBe('string')
    const receipt = s.link
      .passed('edge', 'command_result')
      .find((m) => m.commandId === old.commandId)!
    const ack = s.link.passed('center', 'records_ack').at(-1)!
    expect(receipt.type).toBe('command_result')
    expect(ack.ackedSeq).toBeGreaterThan(0)

    await s.stopEdge()
    await s.startEdge(undefined, 'attempting-before')
    await s.api.until(s.machineId, 'online')
    const lost = await s.api.prompt(id, text)
    s.sameText = { delivered: [text, text, '开始后续'], unsent: lost.turnId }
    await vi.waitFor(
      async () =>
        expect(await readFile(join(s.config.home, '.stopped'), 'utf8')).toBe('attempting-before'),
      patient,
    )
    await s.killEdge()
    await s.startEdge()
    await s.api.until(s.machineId, 'online')
    expect((await s.api.settled(lost.commandId)).error?.code).toBe('command_undelivered')
    await s.api.ended(id, lost.turnId)
    await checkSent(s, 1)
    const kinds = (await s.api.history(id)).records
      .filter((r) => r.turnId === lost.turnId)
      .map((r) => r.kind)
    expect(kinds.some((k) => k === 'agent_message' || k === 'segment')).toBe(false)
    expect(await binding(s)).toEqual(before)

    s.link.replayBeforeNext(receipt)
    s.link.replayBeforeNext(ack)
    const current = await s.api.prompt(id, text)
    expect((await s.api.settled(current.commandId)).status).toBe('done')
    const observed = await vi.waitFor(async () => {
      const currentGroup = await group(s, id, current.turnId)
      expect(currentGroup.stats).toMatchObject({ calls: 1, succeeded: 1 })
      return currentGroup
    }, patient)
    await s.killEdge()
    const marker = stateDir(s.config, 'turns', id + '.json')
    const saved = await readFile(marker, 'utf8')
    expect(saved.includes(current.turnId)).toBe(true)
    const connected = () => s.link.passed('center', 'hello_ok').length
    const beforeRecovery = connected()
    await s.startEdge(undefined, 'full')
    await s.logged('turn not recovered')
    expect(await readFile(join(s.config.home, '.full'), 'utf8')).toBe('turn_end')
    expect((await readFile(marker, 'utf8')) === saved, 'recovery must retain the marker').toBe(true)
    await checkSent(s, 2)
    // 恢复写满后服务继续连接。等这一次握手完成，避免正好切断半个 hello。
    await vi.waitFor(() => expect(connected()).toBeGreaterThan(beforeRecovery), patient)
    await s.killEdge()
    await s.startEdge()
    await s.api.until(s.machineId, 'online')
    expect((await s.api.ended(id, current.turnId)).reason).toBe('interrupted')
    expect(await binding(s)).toEqual(before)
    expect((await group(s, id, current.turnId)).calls).toEqual(observed.calls)
    const messages = (await s.api.records(id))
      .filter((r) => r.kind === 'agent_message')
      .map((r) => [r.turnId, r.body.text])
    expect(messages).toEqual([
      [old.turnId, '旧正文'],
      [current.turnId, '新正文'],
    ])
    expect((await s.api.finished(id, await s.api.prompt(id, '开始后续'))).reason).toBe('completed')
    expect(await binding(s)).toEqual(before)
  },
)

const spool = (s: Stack, id: string, ext: string) =>
  readFile(stateDir(s.config, 'spool', id + ext), 'utf8')
const drained = async (s: Stack, id: string) => {
  const [last] = await s.sql<number>('SELECT last_seq FROM session')
  await vi.waitFor(async () => {
    const lines = (await spool(s, id, '.jsonl')).trimEnd().split('\n')
    expect(lines.length).toBe(1)
    expect(JSON.parse(lines[0]!).next).toBe(last! + 1)
  }, patient)
  return last!
}
scene(
  'F05 丢失确认、同号不同事件、损坏首帧后紧接更大序号',
  {
    scenario: { turns: [[work('first'), gate('tail'), work('second')]] },
    warnings: [
      'record conflict, session sync paused: undefined',
      'cannot verify a record, session sync is paused: undefined',
    ],
    ends: ['closed by the center (1006)'],
  },
  async (s) => {
    const { id } = await s.newSession()
    const lost = s.link.cutBefore(
      'center',
      'records_ack',
      (ack) =>
        ack.type === 'records_ack' &&
        s.link
          .passed('edge', 'records')
          .some((m) => m.records.some((r) => r.kind === 'tool_call' && r.seq <= ack.ackedSeq)),
    )
    const p = await s.api.prompt(id, '检查重传')
    await lost
    const first = (await group(s, id, p.turnId)).calls[0]!
    const source = s.link
      .passed('edge', 'records')
      .flatMap((m) => m.records)
      .find((r) => r.kind === 'tool_call')!
    const last = await s.sql<number>('SELECT last_seq FROM session')
    expect(last[0]).toBeGreaterThanOrEqual(source.seq)
    await s.open('tail')
    await vi.waitFor(
      async () => expect((await spool(s, id, '.jsonl')).includes('turn_end')).toBe(true),
      patient,
    )
    s.link.changeNext('edge', 'records', (m) => ({
      ...m,
      records: m.records.map((r) => (r.seq === source.seq ? { ...r, eventId: 'other_event' } : r)),
    }))
    s.link.restore()
    await s.logged('record conflict, session sync paused')
    expect(s.link.passed('center', 'records_paused').length).toBe(1)
    await vi.waitFor(async () => {
      const { state } = JSON.parse(await spool(s, id, '.txn'))
      expect(state.verifyThrough).toBeGreaterThanOrEqual(source.seq)
      expect(state.ackedSeq).toBeLessThan(source.seq)
      expect((await spool(s, id, '.jsonl')).includes(source.eventId!)).toBe(true)
    }, patient)
    expect(await s.sql<number>('SELECT last_seq FROM session')).toEqual(last)
    s.link.cut()
    const damage = s.link.damageNextBatch()
    s.link.restore()
    const line = await damage
    expect((await s.api.finished(id, p)).reason).toBe('completed')
    const high = await drained(s, id)
    expect(s.link.transfers.some((t) => t.line === line && t.type === 'records_ack')).toBe(false)
    expect(
      s.link.transfers.some((t) => t.line > line && t.type === 'records_ack' && t.through === high),
    ).toBe(true)
    const resent = s.link
      .passed('edge', 'records')
      .flatMap((m) => m.records)
      .filter((r) => r.seq === source.seq)
    expect(resent.length).toBeGreaterThanOrEqual(3)
    expect(resent.every((r) => r.eventId === source.eventId)).toBe(true)
    const { calls, stats } = await group(s, id, p.turnId)
    expect(calls[0]).toMatchObject({
      recordId: first.recordId,
      segmentId: first.segmentId,
      body: { callKey: first.body.callKey },
    })
    expect(calls.length).toBe(2)
    expect(stats).toMatchObject({ calls: 2, succeeded: 2 })
  },
)

scene(
  'F05 恢复旧备份后仅到达丢失回合的迟到补正',
  {
    scenario: {
      turns: [
        [work('base')],
        [running('late'), { do: 'after_turn', steps: [gate('release'), exit('late', 7)] }],
        [work('follow')],
      ],
    },
    warnings: ['there is a gap in the numbers of the records: undefined'],
  },
  async (s) => {
    const { id } = await s.newSession()
    const prior = await s.api.prompt(id, '备份前的回合')
    expect((await s.api.finished(id, prior)).reason).toBe('completed')
    const baseline = await group(s, id, prior.turnId)
    const saved = await drained(s, id)
    const restore = await s.backup()

    const missing = await s.api.prompt(id, '备份后的回合')
    expect((await s.api.finished(id, missing)).reason).toBe('completed')
    expect((await group(s, id, missing.turnId)).stats).toMatchObject({ calls: 1, unknown: 1 })
    s.afterBackup = {
      sessionId: id,
      prompt: await s.api.recorded(id, 'user_message', missing.turnId),
      correctionOnly: { before: await s.api.records(id), boundary: s.api.pushes.length },
    }
    const high = await drained(s, id)
    expect(high).toBeGreaterThan(saved)
    const offset = s.link.passed('edge', 'records').length
    await restore()
    await s.api.until(s.machineId, 'online')
    expect(await s.sql<number>('SELECT last_seq FROM session')).toEqual([saved])
    await s.open('release')
    await vi.waitFor(async () => {
      const sent = s.link.passed('edge', 'records')[offset]
      expect(sent?.confirmedSeq).toBe(high)
      expect(sent?.records.map((r) => [r.seq, r.turnId, r.kind])).toEqual([
        [high + 1, missing.turnId, 'tool_update'],
      ])
      const receipt = s.link.passed('center', 'records_ack').at(-1)
      expect(receipt?.ackedSeq).toBe(high + 1)
      expect(receipt?.rejected).toEqual([{ seq: high + 1, reason: 'invalid_record' }])
    }, patient)
    expect(await drained(s, id)).toBe(high + 1)
    expect((await s.api.session(id)).currentTurn).toBeNull()
    expect(
      await s.sql(
        "SELECT count(*) FROM turn WHERE status='interrupted' AND ended_at IS NOT NULL AND tool_incomplete",
      ),
    ).toEqual([1])
    const live = (await s.api.history(id)).records.filter((r) => r.turnId === missing.turnId)
    expect(live.map((r) => r.kind)).toEqual(['notice'])
    const after = await group(s, id, prior.turnId)
    expect(after.calls).toEqual(baseline.calls)
    expect(after.stats).toEqual(baseline.stats)
    expect((await s.api.finished(id, await s.api.prompt(id, '缺口后继续'))).reason).toBe(
      'completed',
    )
  },
)

scene(
  'F05 已批准后恢复又报告失效，原卡片与计数保持不变',
  {
    scenario: {
      turns: [
        [running('probe'), plan, { do: 'after_turn', steps: [gate('expire'), exit('probe', 7)] }],
      ],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    const p = await s.api.prompt(id, '批准后保留原结果')
    const {
      body: { approvalId },
    } = await s.api.recorded(id, 'approval', p.turnId)
    const answer = await s.api.answer(id, approvalId, 'implement_plan')
    expect((await s.api.settled(answer.commandId)).status).toBe('done')
    expect((await s.api.finished(id, p)).reason).toBe('completed')
    const seq = await drained(s, id)
    const answered = await group(s, id, p.turnId)
    expect(answered.stats).toMatchObject({ approvals: 1, approved: 1, expired: 0 })
    // 复用一条受控的迟到通知的序号，把消息换成重启后报告的失效。中心需正常收下且不改已答复的审批。
    s.link.changeNext('edge', 'records', (m) => {
      const r = m.records[0]!
      return {
        ...m,
        records: [
          {
            seq: r.seq,
            turnId: r.turnId,
            eventId: 'recovery_expiry',
            at: r.at,
            kind: 'approval_resolved',
            body: { approvalId, outcome: 'expired' },
          },
        ],
      }
    })
    await s.open('expire')
    await vi.waitFor(
      async () => expect(s.link.passed('center', 'records_ack').at(-1)?.ackedSeq).toBe(seq + 1),
      patient,
    )
    expect(await drained(s, id)).toBe(seq + 1)
    expect(
      await s.sql(
        "SELECT count(*) FROM record_receipt WHERE kind='approval_resolved' AND rejection IS NULL",
      ),
    ).toEqual([2])
    expect(await s.sql("SELECT count(*) FROM record WHERE kind='approval_resolved'")).toEqual([1])
    expect(await group(s, id, p.turnId)).toEqual(answered)
  },
)

scene(
  'F07 查询已经进入原生历史时删除会话，不返回旧结果且关联与进程全部清理',
  {
    nativeReader: true,
    scenario: { turns: [[command('first')]] },
  },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '删除查询中的会话')
    expect((await s.api.ended(id, turnId)).reason).toBe('completed')
    await drained(s, id)
    const { calls, epoch } = await group(s, id, turnId)
    expect(calls).toHaveLength(1)
    const row = calls[0]!
    await checkHistory(s, id, epoch, row, 'first')
    const counts = () =>
      s.sql<number>(
        'SELECT count(*) FROM tool_call UNION ALL SELECT count(*) FROM tool_scope UNION ALL SELECT count(*) FROM tool_segment',
      )
    expect(await counts()).toEqual([1, 1, 1])
    await s.open('block')
    const pending = detail(s, id, epoch, row)
    const child = await vi.waitFor(async () => {
      const pid = Number(await readFile(join(s.agent.dir, 'reading'), 'utf8'))
      expect(pid).toBeGreaterThan(0)
      return pid
    }, patient)
    await s.api.removeSession(id)
    const failed = await pending
    expect(failed.ok).toBe(false)
    expect(failed.reason).toBe('deleted')
    expect(failed.detail).toBeUndefined()
    await vi.waitFor(() => expect(existsSync('/proc/' + child)).toBe(false), patient)
    expect(await counts()).toEqual([0, 0, 0])
    expect(s.link.passed('center', 'tool_detail_read')).toHaveLength(2)
    expect(s.link.passed('center', 'tool_detail_cancel')).toHaveLength(1)
    expect(await readFile(join(s.agent.dir, 'reads'), 'utf8')).toBe('first\nfirst\n')
  },
)

scene(
  'F02 重号且输入相同无法区分时只报一次缺口，之后的独立调用和结论照常记录',
  {
    nativeReader: true,
    scenario: {
      turns: [
        [
          command('first'),
          command('first', 'two'),
          command('first', 'three'),
          work('later'),
          say('end', '后续正常'),
        ],
      ],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '核对歧义')
    expect((await s.api.ended(id, turnId)).reason).toBe('completed')
    const { calls, stats } = await group(s, id, turnId)
    expect(calls.map((c) => c.body.summary.status)).toEqual(['succeeded', 'succeeded'])
    expect(calls[0]?.body.availability).toBe('ambiguous')
    expect(stats.calls).toBe(2)
    expect(await s.sql<number>('SELECT count(*) FROM turn WHERE tool_incomplete')).toEqual([1])
    const events = s.link.passed('edge', 'records').flatMap((b) => b.records)
    const gaps = events.filter((r) => r.kind === 'tool_tracking' && r.body.mode === 'incomplete')
    expect(new Set(gaps.map((r) => r.seq)).size).toBe(1)
    const revoked = events.find((r) => r.kind === 'tool_update' && r.body.ref?.state === 'conflict')
    expect(revoked?.seq).toBeLessThan(gaps[0]!.seq)
    expect(
      events.some(
        (r) => r.kind === 'agent_message' && r.body.text === '后续正常' && r.seq > gaps[0]!.seq,
      ),
    ).toBe(true)
  },
)

scene(
  'F01 批准后缺少新阶段编号且输入相同，前一条不串结果，审批一次并标记缺口',
  {
    nativeReader: true,
    scenario: {
      turns: [
        [
          command('first'),
          plan,
          gate('execute'),
          command('first', 'later'),
          say('end', '后续正常'),
        ],
      ],
    },
  },
  async (s) => {
    await s.open('hidden')
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '核对阶段')
    const card = await s.api.recorded(id, 'approval', turnId)
    const first = await group(s, id, turnId)
    const answer = await s.api.answer(id, card.body.approvalId, 'implement_plan')
    expect((await s.api.settled(answer.commandId)).status).toBe('done')
    await s.open('execute')
    expect((await s.api.ended(id, turnId)).reason).toBe('completed')
    const { calls, stats } = await group(s, id, turnId)
    expect(calls.map((c) => c.body.callKey)).toEqual(first.calls.map((c) => c.body.callKey))
    expect(stats).toMatchObject({ calls: 1, succeeded: 1, approvals: 1, approved: 1 })
    expect(await s.sql<number>('SELECT count(*) FROM turn WHERE tool_incomplete')).toEqual([1])
    expect(await s.sql<number>("SELECT count(*) FROM record WHERE kind='notice'")).toEqual([0])
  },
)
