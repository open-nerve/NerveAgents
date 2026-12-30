// 只给被测的 Edge 进程安装文件断点。中心是真实进程，独立数据库逐项核对。
import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import type { DurableRecord } from '@nerveagents/protocol'
import { gate, NEVER, stateDir } from '../../edge/test/edge-helpers.js'
import { expectRecovery, type RecoveryEvent } from '../../edge/test/store/recovery-cases.js'
import { patient } from '../helpers/api.js'
import { scene, work, type Stack } from '../helpers/stack.js'

const points = [
  'prepared',
  'attempting',
  'receive',
  'native',
  'delivered',
  'reserve',
  'queue',
  'progress',
  'send',
  'commit',
  'ack',
  'reject',
  'cancel',
  'save',
  'clear',
  'end',
  'forget',
]
const refused = (action: string) => action === 'reject' || action === 'cancel'
const pathOf = (s: Stack, id: string, suffix: string) =>
  stateDir(s.config, 'spool', id + '.' + suffix)

async function waitStop(s: Stack, where: string) {
  const path = join(s.config.home, '.stopped')
  await vi.waitFor(async () => expect(await readFile(path, 'utf8')).toBe(where), patient)
  await unlink(path)
}

async function count(s: Stack) {
  return (await s.agent.log()).filter((e) => e.kind === 'request' && e.method === 'session/prompt')
    .length
}

async function pending(s: Stack, id: string) {
  const disk = await readFile(pathOf(s, id, 'jsonl'), 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return ''
    throw e
  })
  return disk
    .trimEnd()
    .split('\n')
    .slice(1)
    .map((line) => JSON.parse(line) as DurableRecord)
}
type Receipt = { seq: number; turnId: string; eventId: string | null; kind: string }
const receipts = (s: Stack) =>
  s.sql<Receipt>(
    `SELECT json_build_object('seq',seq,'eventId',event_id,'kind',kind,'turnId',turn_id) FROM record_receipt ORDER BY seq`,
  )
async function overlap(s: Stack, id: string, expected: 0 | 1, unknown: boolean) {
  const executions = await count(s)
  const disk = await pending(s, id)
  const stored = await receipts(s)
  const wire = s.link
    .passed('edge', 'records')
    .filter((m) => m.sessionId === id)
    .flatMap((m) => m.records)
  const seen = new Map<number, DurableRecord>()
  for (const r of [...wire, ...disk]) {
    if (seen.has(r.seq)) expect(r).toStrictEqual(seen.get(r.seq))
    else seen.set(r.seq, r)
  }
  const parts = stored.map((m) => {
    const r = seen.get(m.seq)
    expect(r).toMatchObject(m)
    return { ...r!, sessionId: id }
  })
  const originals: RecoveryEvent[] = [...seen.values()]
    .sort((a, b) => a.seq - b.seq)
    .map((r) => ({ ...r, sessionId: id }))
  const present = new Set(disk.map((r) => r.seq)),
    committed = new Set(stored.map((r) => r.seq))
  expectRecovery(
    originals,
    originals.map((r) =>
      present.has(r.seq) ? (committed.has(r.seq) ? 'both' : 'edge') : 'center',
    ),
    unknown ? { unknown: expected } : expected ? 'sent' : 'unsent',
    { executions, pending: disk.map((r) => ({ ...r, sessionId: id })), processed: parts },
  )
  return { disk, stored }
}

async function rejectRequest(s: Stack) {
  // 故障只发生在本场景新建的数据库中。真正拒收来自中心的单行重试。
  await s.sql(`CREATE FUNCTION reject_approval() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION USING ERRCODE='22000', MESSAGE='test refusal'; END $$;
 CREATE TRIGGER reject_approval BEFORE INSERT ON approval FOR EACH ROW EXECUTE FUNCTION reject_approval()`)
}

const once = points.flatMap((action) => ['before', 'after'].map((side) => [action + '-' + side]))
const twice = [
  ['send-before', 'commit-after'],
  ['reject-before', 'reject-after'],
  ['cancel-before', 'cancel-after'],
  ['save-before', 'save-after'],
  ['save-after', 'clear-after'],
  ['end-before', 'forget-before'],
]
for (const stages of [...once, ...twice]) {
  const where = stages[0]!
  const second = stages[1]
  const action = where.split('-')[0]!
  const refusal = refused(action)
  const noSend = ['prepared', 'attempting'].includes(action) || where === 'receive-before'
  const unknown =
    where === 'attempting-after' ||
    action === 'receive' ||
    action === 'native' ||
    where === 'delivered-before'
  const early = action === 'native' || where === 'receive-after'
  const frozen = where === 'send-after' || where === 'commit-before'
  const committed = where === 'ack-before' || where === 'commit-after'
  const finish = action === 'end' || action === 'forget'
  const scenario = {
    turns: [
      [
        ...(early ? [gate('native')] : []),
        work('one'),
        ...(refusal ? [{ do: 'permission' as const, title: '需要审批' }] : []),
        ...(finish ? [] : [NEVER]),
      ],
    ],
  }
  scene(
    '工具恢复 ' + stages.join(' 重启后 '),
    {
      scenario,
      toolCut: where,
      warnings: refusal ? ['the database refuses a record: undefined'] : [],
    },
    async (s) => {
      const { id } = await s.newSession()
      if (refusal) await rejectRequest(s)
      const interrupted = frozen
        ? s.link.cutBefore('edge', 'records')
        : committed
          ? s.link.cutBefore('center', 'records_ack')
          : waitStop(s, where)
      const { turnId, commandId } = await s.api.prompt(id, '检查工具')
      await interrupted
      if (!noSend) await vi.waitFor(async () => expect(await count(s)).toBe(1), patient)
      if (where === 'native-after') {
        await s.open('native')
        const native = (await s.agent.log()).find((e) => e.method === 'session/prompt')!.params as {
          sessionId: string
        }
        await vi.waitFor(
          async () =>
            expect(
              await readFile(
                join(s.agent.dir, 'state/sessions', native.sessionId + '.json'),
                'utf8',
              ),
            ).toContain('tool_call'),
          patient,
        )
      }
      await s.killEdge()
      const journal = await readFile(pathOf(s, id, 'txn'), 'utf8').catch(
        (e: NodeJS.ErrnoException) => {
          if (e.code === 'ENOENT') return ''
          throw e
        },
      )
      const tx = journal
        ? (
            JSON.parse(journal) as {
              state: {
                ackedSeq: number
                work?: { adding?: DurableRecord; receiving?: object }
                log?: { through: number }
              }
            }
          ).state
        : undefined
      const draft = tx?.work?.adding
      const seen = await overlap(s, id, noSend ? 0 : 1, unknown)
      if (frozen || ['reserve', 'queue', 'progress'].includes(action) || where === 'send-before')
        expect(seen.stored).toHaveLength(0)
      if (where === 'reserve-before') expect(tx).toBeUndefined()
      if (
        [
          'reserve-after',
          'queue-before',
          'queue-after',
          'progress-before',
          'progress-after',
          'send-before',
        ].includes(where)
      ) {
        expect(draft).toMatchObject({
          seq: 1,
          turnId,
          kind: 'tool_tracking',
          body: { mode: 'enabled' },
        })
        expect(tx?.ackedSeq).toBe(0)
        expect(tx?.log).toBeUndefined()
        if (where === 'reserve-after' || where === 'queue-before') expect(seen.disk).toEqual([])
        else expect(seen.disk[0]).toStrictEqual(draft)
      }
      if (where === 'reject-after' || action === 'cancel') expect(tx?.work?.receiving).toBeDefined()
      if (where === 'save-before' || where === 'ack-after') expect(tx?.ackedSeq).toBe(0)
      if (where === 'save-after' || action === 'clear') expect(tx?.ackedSeq).toBeGreaterThan(0)
      if (where === 'clear-after') expect(seen.disk).toHaveLength(0)
      if (where === 'end-after')
        expect([...seen.disk, ...seen.stored].some((r) => r.kind === 'turn_end')).toBe(true)
      if (committed || action === 'save')
        expect(seen.stored[0]?.eventId).toEqual(seen.disk[0]?.eventId)
      if (frozen || committed) s.link.restore()
      if (second) {
        const lose = second === 'commit-after'
        const again = lose ? s.link.cutBefore('center', 'records_ack') : waitStop(s, second)
        await s.startEdge(undefined, second)
        await again
        await s.killEdge()
        await overlap(s, id, 1, false)
        if (lose) s.link.restore()
      }
      await s.startEdge()
      await s.api.until(s.machineId, 'online')
      const final = await s.api.settled(commandId)
      if (unknown) expect(final.error?.code).toBe('command_result_unknown')
      if (where === 'prepared-after' || where === 'attempting-before')
        expect(final.error?.code).toBe('command_undelivered')
      await s.api.ended(id, turnId)
      await vi.waitFor(async () => expect(await pending(s, id)).toHaveLength(0), patient)
      await s.stopEdge()
      const prior = await receipts(s)
      if (draft)
        expect(prior.find((r) => r.seq === draft.seq)).toMatchObject({
          kind: draft.kind,
          eventId: draft.eventId,
          turnId: draft.turnId,
        })
      for (const r of seen.disk)
        expect(prior.find((one) => one.seq === r.seq)).toMatchObject({
          kind: r.kind,
          eventId: r.eventId,
          turnId: r.turnId,
        })
      expect(prior.map((r) => r.seq)).toEqual(prior.map((_, i) => i + 1))
      if (refusal)
        expect(
          await s.sql("SELECT count(*) FROM record_receipt WHERE rejection='approval_unavailable'"),
        ).toEqual([1])
      await s.startEdge()
      await s.api.until(s.machineId, 'online')
      expect(await count(s)).toBe(noSend ? 0 : 1)
      expect(await receipts(s)).toEqual(prior)
      expect((await s.api.records(id)).filter((r) => r.kind === 'turn_end')).toHaveLength(1)
      expect(await s.sql('SELECT count(*) FROM tool_call')).toEqual([
        draft?.kind === 'tool_call' ||
        seen.disk.some((r) => r.kind === 'tool_call') ||
        seen.stored.some((r) => r.kind === 'tool_call')
          ? 1
          : 0,
      ])
    },
  )
}
