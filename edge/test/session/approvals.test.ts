import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Diff, Step } from '../fake-agent/scenario.js'
import { cleanup, slow, start, type Started } from './helpers.js'

afterEach(cleanup)

const command = { command: 'git push', cwd: '/work' }
const push: Step = { do: 'tool', id: 'c1', kind: 'execute', titles: ['Push'], command }
const ask: Step = { do: 'permission', toolId: 'c1', title: 'Push?', withCommand: true }
const done: Step = { do: 'message', id: 'm1', parts: ['Done.'] }
const notPending = { code: 'approval_not_pending' }

/** agent 收到的回答 */
const answers = async (s: Started) =>
  (await s.f.log())
    .filter((e) => e.method === 'session/request_permission' && e.kind === 'response')
    .map((e) => (e.result as { outcome: unknown }).outcome)

async function asked(s: Started) {
  await s.prompt()
  return (await s.recorded('approval_requested')).body
}

describe('an approval', { timeout: 30_000 }, () => {
  it.each([
    { optionId: 'yes', after: ['agent_message', 'turn_end'], reason: 'completed' },
    // Codex 被拒绝后把整个回合停下
    { optionId: 'no', after: ['turn_end'], reason: 'cancelled' },
  ])('is answered with $optionId', async ({ optionId, after, reason }) => {
    const s = await start({ turns: [[push, ask, done]] })
    const body = await asked(s)
    expect(body).toEqual({
      approvalId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      toolKind: 'execute',
      title: 'Push?',
      detail: command,
      options: [
        { optionId: 'yes', kind: 'allow_once', label: 'Allow once' },
        { optionId: 'yes-always', kind: 'allow_always', label: 'Always allow' },
        { optionId: 'no', kind: 'reject_once', label: 'Reject' },
      ],
    })
    const { approvalId } = body
    expect(s.marks.all()).toMatchObject([{ pendingApprovals: [approvalId] }])
    await s.manager.answerApproval('s1', approvalId, optionId)
    const [requested, resolved, ...rest] = await s.ended()
    expect(requested).toMatchObject({ kind: 'approval_requested' })
    expect(resolved).toEqual({
      kind: 'approval_resolved',
      body: { approvalId, outcome: 'answered', optionId },
    })
    expect(rest.map((record) => record.kind)).toEqual(after)
    expect(rest.at(-1)!.body).toMatchObject({ reason })
    expect(await answers(s)).toEqual([{ outcome: 'selected', optionId }])
    // 已经处理过的
    await expect(s.manager.answerApproval('s1', approvalId, 'yes')).rejects.toMatchObject(
      notPending,
    )
    await s.expectWorks()
  })

  it('expires when the turn is cancelled', async () => {
    const s = await start({ turns: [[push, ask, done]] })
    const { approvalId } = await asked(s)
    await s.manager.cancel('s1', 't1')
    // 取消已经发出，回答来晚了：由驱动说了算
    await expect(s.manager.answerApproval('s1', approvalId, 'yes')).rejects.toMatchObject(
      notPending,
    )
    // 再取消一次什么也不做
    await s.manager.cancel('s1', 't1')
    expect(await s.ended()).toMatchObject([
      { kind: 'approval_requested' },
      { kind: 'approval_resolved', body: { approvalId, outcome: 'expired' } },
      { kind: 'turn_end', body: { reason: 'cancelled' } },
    ])
    expect(await answers(s)).toEqual([{ outcome: 'cancelled' }])
    const cancels = (await s.f.log()).filter((e) => e.method === 'session/cancel')
    expect(cancels).toHaveLength(1)
    await s.expectWorks()
  })

  it('stays answered when the turn is cancelled right after', async () => {
    const s = await start({ turns: [[push, ask, { do: 'wait' }]] })
    const { approvalId } = await asked(s)
    await Promise.all([
      s.manager.answerApproval('s1', approvalId, 'yes'),
      s.manager.cancel('s1', 't1'),
    ])
    expect(await s.ended()).toMatchObject([
      { kind: 'approval_requested' },
      { kind: 'approval_resolved', body: { outcome: 'answered', optionId: 'yes' } },
      { kind: 'turn_end', body: { reason: 'cancelled' } },
    ])
    expect(await answers(s)).toEqual([{ outcome: 'selected', optionId: 'yes' }])
    await s.expectWorks()
  })

  it('stays pending after an answer that is not possible', async () => {
    const s = await start({ turns: [[push, ask]] })
    const { approvalId } = await asked(s)
    const answer = (id: string, optionId: string, sessionId = 's1') =>
      s.manager.answerApproval(sessionId, id, optionId)
    await expect(answer(approvalId, 'maybe')).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(answer('unknown', 'yes')).rejects.toMatchObject(notPending)
    await expect(answer(approvalId, 'yes', 's2')).rejects.toMatchObject(notPending)
    expect(s.records().map((r) => r.kind)).toEqual(['approval_requested'])
    await answer(approvalId, 'yes')
    expect((await s.ended()).at(-1)!.body).toMatchObject({ reason: 'completed' })
    await s.expectWorks()
  })

  it('expires when the agent takes it back, and the turn goes on', async () => {
    const s = await start({ turns: [[push, { ...ask, withdrawOn: 'back' }, done]] })
    const { approvalId } = await asked(s)
    await writeFile(join(s.f.dir, 'back'), '')
    expect(await s.ended()).toMatchObject([
      { kind: 'approval_requested' },
      { kind: 'approval_resolved', body: { approvalId, outcome: 'expired' } },
      { kind: 'agent_message' },
      { kind: 'turn_end', body: { reason: 'completed' } },
    ])
    await expect(s.manager.answerApproval('s1', approvalId, 'yes')).rejects.toMatchObject(
      notPending,
    )
    await s.expectWorks()
  })

  it('has its own id every time, and leaves the mark once it is resolved', async () => {
    const wait: Step = { do: 'wait' }
    const s = await start({ turns: [[push, { ...ask, noWait: true }, ask, wait]] })
    await s.prompt()
    const ids = await vi.waitFor(() => {
      const found = s.records().flatMap((r) => (r.kind === 'approval_requested' ? [r.body] : []))
      expect(found).toHaveLength(2)
      return found.map((body) => body.approvalId)
    }, slow)
    expect(new Set(ids).size).toBe(2)
    expect(s.marks.all()).toMatchObject([{ pendingApprovals: ids }])
    await s.manager.answerApproval('s1', ids[1]!, 'yes')
    await vi.waitFor(
      () => expect(s.marks.all()).toMatchObject([{ pendingApprovals: [ids[0]] }]),
      slow,
    )
    await s.manager.cancel('s1', 't1')
    const resolved = (await s.ended()).filter((r) => r.kind === 'approval_resolved')
    expect(resolved.map((r) => r.body)).toEqual([
      { approvalId: ids[1], outcome: 'answered', optionId: 'yes' },
      { approvalId: ids[0], outcome: 'expired' },
    ])
  })

  it('is cut when it changes more than 1,000 files', async () => {
    const diffs: Diff[] = Array.from({ length: 1001 }, (_, i) => ({
      path: `/work/${i}`,
      oldText: i % 2 ? 'old' : null,
      newText: 'new',
    }))
    const edit: Step = { do: 'tool', id: 'c1', kind: 'edit', titles: ['Edit'], diffs }
    const s = await start({
      turns: [[edit, { do: 'permission', toolId: 'c1', title: 'Edit files' }]],
    })
    const { approvalId, detail } = await asked(s)
    expect(detail).toEqual({ diffs: diffs.slice(0, 1000), truncated: true })
    await s.manager.answerApproval('s1', approvalId, 'yes')
    await s.ended()
    await s.expectWorks()
  })
})
