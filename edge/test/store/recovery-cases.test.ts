import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DurableRecord } from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { createUplink } from '../../src/link/uplink.js'
import { recover } from '../../src/recovery.js'
import { openCommandStore } from '../../src/store/commands.js'
import { hashPrompt, openRunningTurns } from '../../src/store/running-turns.js'
import { openSpool, type Spool } from '../../src/store/spool.js'
import { driverOf, fake, methodsSeen, type Fake } from '../driver/helpers.js'
import { say, talk } from '../edge-helpers.js'
import { memoryLog, soon } from '../link/helpers.js'
import { cleanup, manualClock, start } from '../session/helpers.js'
import { fillDiskMidWrite, tempDir } from './helpers.js'
import { expectRecovery, interruptedTurn, type RecoveryEvent } from './recovery-cases.js'

afterEach(cleanup)

async function reopen(root: string) {
  const spool = await openSpool(join(root, 'spool'))
  const runningTurns = await openRunningTurns(join(root, 'turns'))
  const commands = await openCommandStore(join(root, 'commands'))
  expect([...spool.damaged, ...runningTurns.damaged, ...commands.damaged]).toEqual([])
  return { spool, runningTurns, commands }
}

async function restart(root: string, agent: Fake) {
  const stores = await reopen(root)
  await recover({
    ...stores,
    clock: manualClock(),
    log: memoryLog().log,
    drivers: { codex: driverOf(agent) },
    checkDir: async (resolvedPath) => ({ resolvedPath }),
  })
  return reopen(root)
}

const prompts = async (agent: Fake) =>
  (await methodsSeen(agent)).filter((method) => method === 'session/prompt').length

const records = (sessionId: string, batch: DurableRecord[]): RecoveryEvent[] =>
  batch.map((record) => {
    const { seq, turnId, kind, body } = record
    const id = kind === 'agent_message' ? { nativeId: record.nativeId } : {}
    return { sessionId, turnId, seq, kind, body, ...id }
  })

/** 只收第一批，确认前断线。中心侧的副本从实际发出的帧取。 */
async function upload(spool: Spool) {
  const received: RecoveryEvent[] = []
  const uplink = createUplink({
    spool,
    connection: {
      buffered: 0,
      drained: async () => {},
      send(frame) {
        const parsed = parseEdgeToCenter(JSON.stringify(frame))
        if (parsed.type === 'records') received.push(...records(parsed.sessionId, parsed.records))
        return true
      },
    },
    isOpen: () => false,
    rewatch: () => {},
    clock: manualClock(),
    log: memoryLog().log,
  })
  uplink.online(Symbol())
  await vi.waitFor(() => expect(received.length).toBeGreaterThan(0), soon)
  uplink.offline()
  return received
}

describe('recovery across two reopens', { timeout: 30_000 }, () => {
  it('never sends a prompt when writing the initial mark runs out of space', async () => {
    const session = await start()
    await fillDiskMidWrite()
    await expect(session.prompt()).rejects.toMatchObject({
      code: 'storage_error',
      cause: { code: 'ENOSPC' },
    })
    await session.manager.stop()
    const spool = await openSpool(session.spoolDir)
    expect((await openRunningTurns(session.marksDir)).all()).toEqual([])
    expectRecovery([], [], 'unsent', {
      pending: records('s1', spool.pending('s1')),
      processed: [],
      executions: await session.sent(),
    })
  })

  it.each([0, 1] as const)(
    'has no delivery evidence, previously executed %i times',
    async (count) => {
      const root = await tempDir()
      const agent = await fake({ turns: [[say('old', 'not attributable')]] })
      const { commands } = await reopen(root)
      expect(await commands.begin('c1', 't1')).toBe(true)
      if (count === 1) await talk(agent, ['go'])

      for (let i = 0; i < 2; i++) {
        const again = await restart(root, agent)
        expect(await again.commands.begin('c1', 't1')).toBe(false)
        expect(again.commands.get('c1')).toMatchObject({
          state: 'done',
          result: { ok: false, error: { code: 'command_result_unknown' } },
        })
        expectRecovery(
          [],
          [],
          { unknown: count },
          {
            pending: again.spool.sessions().flatMap((id) => records(id, again.spool.pending(id))),
            processed: [],
            executions: await prompts(agent),
          },
        )
      }
    },
  )

  it('recovers only the missing tail after a short write, then replays an unacked batch', async () => {
    const root = await tempDir()
    const agent = await fake({ turns: [[say('m1', 'first'), say('m2', 'second')]] })
    const { commands, runningTurns, spool } = await reopen(root)
    expect(await commands.begin('c1', 't1')).toBe(true)
    const nativeSessionId = await talk(agent, ['go'])
    const result = { ok: true, result: { nativeSessionId } }
    await commands.finish('c1', result)
    const mark = {
      turnId: 't1',
      agent: 'codex' as const,
      cwd: agent.dir,
      options: {},
      nativeSessionId,
      lastSeq: 40,
      promptHash: hashPrompt('go'),
    }
    await runningTurns.mark('s1', mark)
    await runningTurns.addNativeId('s1', 'm1', 'first')
    const base = { at: new Date(0).toISOString(), turnId: 't1' }
    await spool.append(
      's1',
      { ...base, kind: 'agent_message', nativeId: 'm1', body: { text: 'first' } },
      40,
    )
    await runningTurns.addApproval('s1', 'a1')
    await spool.append('s1', {
      ...base,
      kind: 'approval_requested',
      body: {
        approvalId: 'a1',
        toolKind: 'execute',
        title: 'check',
        detail: {},
        options: [{ optionId: 'yes', kind: 'allow_once', label: 'Allow' }],
      },
    })
    await spool.append('s1', {
      ...base,
      kind: 'approval_resolved',
      body: { approvalId: 'a1', outcome: 'answered', optionId: 'yes' },
    })

    // 答复仍在待发，标记尚未撤销。补第二句时写到一半报 ENOSPC。
    await fillDiskMidWrite()
    const failed = await restart(root, agent)
    expect(failed.runningTurns.all()).toMatchObject([
      { ...mark, sessionId: 's1', pendingApprovals: ['a1'] },
    ])
    expect(await failed.commands.begin('c1', 't1')).toBe(false)
    expectRecovery(interruptedTurn.slice(0, 3), ['edge', 'edge', 'edge'], 'sent', {
      pending: records('s1', failed.spool.pending('s1')),
      processed: [],
      executions: await prompts(agent),
    })
    await failed.spool.append('s2', {
      ...base,
      turnId: 'other',
      kind: 'agent_message',
      nativeId: 'm1',
      body: { text: 'independent' },
    })
    const healthy = (await reopen(root)).spool
    expect(healthy.pending('s2')).toMatchObject([
      { seq: 1, turnId: 'other', body: { text: 'independent' } },
    ])
    await healthy.ack('s2', 1)

    const first = await restart(root, agent)
    expect(first.runningTurns.all()).toEqual([])
    const processed = await upload(first.spool)
    expectRecovery(interruptedTurn, ['both', 'both', 'both', 'both', 'both'], 'sent', {
      pending: records('s1', first.spool.pending('s1')),
      processed,
      executions: await prompts(agent),
    })
    // 只确认前两条。过早清掉已答复项、再补一次失效，或结尾换号都应失败。
    await first.spool.ack('s1', 42)
    const second = await restart(root, agent)
    expect(second.commands.unacked()).toEqual([{ commandId: 'c1', result }])
    expect(second.runningTurns.all()).toEqual([])
    expectRecovery(interruptedTurn, ['center', 'center', 'both', 'both', 'both'], 'sent', {
      pending: records('s1', second.spool.pending('s1')),
      processed,
      executions: await prompts(agent),
    })
    expect(await upload(second.spool)).toEqual(processed.slice(2))
    await second.spool.ack('s1', 45)

    // 旧回合迟到的清理不能抹掉新回合的标记。
    await second.runningTurns.mark('s1', { ...mark, turnId: 't2', lastSeq: 45 })
    await second.runningTurns.clear('s1', 't1')
    const final = await reopen(root)
    expect(final.runningTurns.all()).toMatchObject([{ sessionId: 's1', turnId: 't2', lastSeq: 45 }])
    expect(final.spool.lastEndedTurn('s1')).toBe('t1')
    expect(final.spool.pendingCount()).toBe(0)
  })
})
