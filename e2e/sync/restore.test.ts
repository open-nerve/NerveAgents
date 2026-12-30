// 真正把测试库恢复到过去。边缘的目录和假 agent 的原生历史保持不动。
import { readFile } from 'node:fs/promises'
import { expect, vi } from 'vitest'
import { gate, say, stateDir } from '../../edge/test/edge-helpers.js'
import { patient, refusal } from '../helpers/api.js'
import { scene, work, type Stack } from '../helpers/stack.js'

const scenario = {
  byPrompt: {
    留下历史: [say('before', '备份之前已结束的回合')],
    开始第一件事: [say('first', '备份时正在做'), work('check'), gate('finish')],
    开始另一件事: [
      { do: 'permission' as const, title: '备份之后才出现的审批' },
      say('forbidden', '旧审批不能生效'),
    ],
    恢复后继续: [say('after', '恢复后也能继续')],
  },
}

const seq = async (s: Stack) => (await s.sql<number>('SELECT last_seq FROM session'))[0]!

// 等中心确认、边缘把已确认的记录从待发文件中去掉。否则测到的可能只是重传。
async function acknowledged(s: Stack, id: string) {
  const last = await seq(s)
  await vi.waitFor(async () => {
    const text = await readFile(stateDir(s.config, 'spool', id + '.jsonl'), 'utf8')
    const lines = text.trimEnd().split('\n')
    expect(lines.length).toBe(1)
    expect(JSON.parse(lines[0]!).next).toBe(last + 1)
  }, patient)
  return last
}

async function sameMachine(s: Stack, before: number) {
  await s.api.until(s.machineId, 'online')
  const greetings = s.link.passed('edge', 'hello').slice(before)
  expect(greetings.length).toBeGreaterThan(0)
  expect(JSON.stringify(greetings).includes(s.config.credential)).toBe(false)
  expect(greetings.some((h) => 'credential' in h)).toBe(false)
  expect(
    greetings.every((h) => h.machineId === s.machineId && h.matches(s.config.credential)),
  ).toBe(true)
  expect(s.homes.size).toBe(1)
  expect(s.edge.home === s.config.home).toBe(true)
}

const gap = 'there is a gap in the numbers of the records: undefined'

for (const state of ['回合 A 仍在运行', '回合 A 已经结束', '回合 B 正等审批']) {
  const running = state === '回合 A 仍在运行'
  const approval = state === '回合 B 正等审批'
  const warnings = running ? [] : [gap]
  scene('恢复备份时' + state + '，取消一次后能继续会话', { scenario, warnings }, async (s) => {
    const { api } = s
    const { id } = await s.newSession()
    expect((await api.finished(id, await api.prompt(id, '留下历史'))).reason).toBe('completed')
    const a = await api.prompt(id, '开始第一件事')
    await api.settled(a.commandId)
    await vi.waitFor(async () => {
      const page = await api.history(id)
      expect(
        page.records.find((row) => row.kind === 'segment' && row.turnId === a.turnId)?.body,
      ).toMatchObject({ calls: 1, succeeded: 1 })
    }, patient)
    await api.recorded(id, 'agent_message', a.turnId)
    expect((await api.session(id)).currentTurn).toMatchObject({ id: a.turnId, status: 'running' })
    const history = await api.records(id)
    const count = await s.sql<number>('SELECT count(*) FROM record')
    const visible = await s.sql<number>(
      "SELECT count(*) FROM record WHERE kind IN ('user_message','agent_message','notice','approval_requested','turn_end')",
    )
    expect(visible).toEqual([history.length])
    expect(count[0]).toBeGreaterThan(history.length)
    const beforeRecords = (await api.history(id)).records
    const saved = await acknowledged(s, id)
    const restore = await s.backup()

    if (!running) {
      await s.open('finish')
      expect((await api.ended(id, a.turnId)).reason).toBe('completed')
    }
    const b = approval ? await api.prompt(id, '开始另一件事') : undefined
    const pending = b && (await api.recorded(id, 'approval', b.turnId))
    if (pending && b) {
      await api.settled(b.commandId)
      s.afterBackup = { sessionId: id, prompt: await api.recorded(id, 'user_message', b.turnId) }
      expect(pending.body.state.status).toBe('pending')
      expect((await api.session(id)).currentTurn).toMatchObject({
        id: b.turnId,
        status: 'awaiting_approval',
      })
    }
    const latest = await acknowledged(s, id)
    if (!running) expect(latest).toBeGreaterThan(saved)
    const sent = s.link.passed('edge', 'records').length
    const before = s.link.passed('edge', 'hello').length
    await restore()
    await sameMachine(s, before)
    expect(await api.records(id)).toEqual(history)
    expect((await api.history(id)).records).toEqual(beforeRecords)
    expect(await s.sql('SELECT count(*) FROM record')).toEqual(count)
    expect(await seq(s)).toBe(saved)
    expect((await api.session(id)).currentTurn).toMatchObject({ id: a.turnId, status: 'running' })

    let page = api
    if (pending) {
      const { approvalId, options } = pending.body
      const allow = options.find((o) => o.kind === 'allow_once')!.optionId
      expect(await refusal(api.answer(id, approvalId, allow))).toMatchObject({
        code: 'approval_not_pending',
      })
      const again = s.link.passed('edge', 'hello').length
      await s.stopEdge()
      await api.until(s.machineId, 'offline')
      await s.startEdge()
      await sameMachine(s, again)
      expect((await api.ended(id, pending.turnId)).reason).toBe('interrupted')
      page = await s.browser(s.password)
      expect((await page.watch(id)).currentTurn).toMatchObject({
        id: a.turnId,
        status: 'running',
      })
      expect((await page.records(id)).filter((r) => r.kind === 'approval')).toEqual([])
      expect(await refusal(page.answer(id, approvalId, allow))).toMatchObject({
        code: 'approval_not_pending',
      })
      expect(
        (await s.agent.log()).some(
          (entry) =>
            entry.kind === 'response' &&
            entry.method === 'session/request_permission' &&
            (entry.result as { outcome?: { outcome?: string } })?.outcome?.outcome === 'selected',
        ),
      ).toBe(false)
      expect(await s.sql("SELECT count(*) FROM command WHERE kind='answer_approval'")).toEqual([0])
    }
    // 对已经在边缘结束的 A，取消命令会答没有这个回合，中心据此把 A 收尾。
    const cancel = await page.cancel(id, a.turnId)
    expect(await api.settled(cancel.commandId)).toMatchObject(
      running ? { status: 'done' } : { status: 'failed', error: { code: 'no_turn_in_progress' } },
    )
    expect((await api.ended(id, a.turnId)).reason).toBe(running ? 'cancelled' : 'interrupted')
    expect((await api.session(id)).currentTurn).toBeNull()
    expect(await s.sql("SELECT count(*) FROM command WHERE kind='cancel'")).toEqual([1])
    const c = await page.prompt(id, '恢复后继续')
    expect((await api.finished(id, c)).reason).toBe('completed')
    expect(await api.texts(id)).toEqual(['备份之前已结束的回合', '备份时正在做', '恢复后也能继续'])
    // 恢复的是中心。边缘要沿用本机的序号，不能把中心备份里的老序号当成下一条。
    expect(s.link.passed('edge', 'records')[sent]?.records[0]?.seq).toBe(latest + 1)
    expect(await acknowledged(s, id)).toBeGreaterThan(latest)
    if (!running)
      expect(s.written().includes('there is a gap in the numbers of the records')).toBe(true)
    const all = await page.records(id)
    if (!running) {
      expect(s.link.passed('edge', 'records')[sent]?.confirmedSeq).toBe(latest)
      const lost = all.filter((r) => r.kind === 'notice' && r.body.code === 'storage_error')
      expect(lost.map((r) => r.turnId)).toEqual([b?.turnId ?? c.turnId])
    }

    if (page !== api) page.close()
    expect(all.slice(0, history.length)).toEqual(history)
    expect(all.filter((r) => r.turnId === c.turnId).map((r) => r.kind)).toEqual([
      'user_message',
      // 新回合先上报跟踪起点，中心这时就能发现缺口。
      ...(!running && !approval ? ['notice'] : []),
      'agent_message',
      'turn_end',
    ])
  })
}
