// 跨进程测试自己也要经得住这些故障
import { expect, test, vi } from 'vitest'
import { say } from '../../edge/test/edge-helpers.js'
import { patient } from '../helpers/api.js'
import { complaints, reassembled } from '../helpers/check.js'
import { scene, work } from '../helpers/stack.js'

scene('核对：握手时断线，离线时间没有推送也能重启中心', {}, async (s) => {
  s.link.cut()
  await s.api.until(s.machineId, 'offline')
  const cut = s.link.cutBefore('center', 'hello_ok')
  s.link.restore()
  await cut
  await s.restartServer()
  s.link.restore()
  await s.api.until(s.machineId, 'online')
})

scene(
  '核对：中心恢复前已连上，恢复后连接自己断开仍要记下',
  { ends: ['closed by the center (1006)'] },
  async (s) => {
    s.link.cut()
    await s.api.until(s.machineId, 'offline')
    s.link.leaving('center')
    s.link.restore()
    await s.api.until(s.machineId, 'online')
    s.link.back('center')
    await s.api.removeMachine(s.machineId)
    await vi.waitFor(() => expect(s.link.trace()).toContain('closed by the center'), patient)
    s.link.cut()
  },
)

scene('核对：删除会话后只重订还在的会话', {}, async (s) => {
  const first = await s.newSession()
  const second = await s.newSession()
  await s.api.removeSession(first.id)
  await s.api.pushed('session_removed', (p) => p.sessionId === first.id)
  await s.restartServer()
  const after = s.api.pushes.slice(s.api.connections.at(-1)!.from)
  expect(after.flatMap((p) => (p.type === 'subscribed' ? [p.session.id] : []))).toEqual([second.id])
  expect(after.some((p) => p.type === 'session_removed')).toBe(false)
})

scene('核对：网页断线期间移除机器，重订时中心说会话已删除', {}, async (s) => {
  const { id } = await s.newSession()
  s.link.cut()
  await s.api.until(s.machineId, 'offline')
  const closed = s.api.closed()
  s.api.close()
  await closed
  await s.api.removeMachine(s.machineId)
  await s.killServer()
  await s.startServer()
  await s.api.pushed('session_removed', (p) => p.sessionId === id, s.api.connections.at(-1)!.from)
})

test('核对：只允许中心停止时因握手中断而发出的警告', () => {
  const hello = (reason: string, level = 'WARN') =>
    JSON.stringify({
      level,
      msg: 'a machine cannot connect',
      reason: `the hello cannot be checked: ${reason}`,
    })
  const stop = JSON.stringify({ level: 'INFO', msg: 'the server ends its work' })
  const start = JSON.stringify({ level: 'INFO', msg: 'server listening' })
  const closing = hello('the server is stopping')
  const canceled = hello('read the machine: context canceled')
  const broken = hello('read the machine: EOF')
  const late = hello('context deadline exceeded')
  const error = hello('the server is stopping', 'ERROR')
  const lines = [canceled, stop, closing, canceled, broken, late, error, start, closing]
  expect(complaints(lines.join('\n'), [])).toEqual([canceled, broken, late, error, closing])
})

scene('核对：中心被杀，已落库的指令结果没有推到网页', {}, async (s) => {
  const { id } = await s.newSession()
  // 在网页这头丢掉结果，确定地重现中心来不及推送的间隙。
  const closed = s.api.closed()
  s.api.close()
  await closed
  const sent = await s.api.prompt(id, '中心停止前发的')
  await s.api.ended(id, sent.turnId)
  await vi.waitFor(async () => {
    const done = await s.sql(`SELECT to_json(status) FROM command WHERE id = '${sent.commandId}'`)
    expect(done).toEqual(['done'])
  }, patient)
  await s.killServer()
  await s.startServer()
  expect(s.api.statuses(sent.commandId)).toEqual([])
  expect(await s.api.settled(sent.commandId, { timeout: 500, interval: 50 })).toEqual({
    id: sent.commandId,
    kind: 'prompt',
    sessionId: id,
    status: 'done',
  })
  expect((await s.api.finished(id, sent)).reason).toBe('completed')
  expect(s.api.statuses(sent.commandId)).toEqual([])

  // 恢复后故意丢掉一条推送。即使数据库里有结果也不能算收到。
  await s.api.until(s.machineId, 'online')
  const next = await s.api.prompt(id, '中心恢复后发的')
  await s.api.finished(id, next)
  const pushes = s.api.pushes
  const final = pushes.findLastIndex((p) => p.type === 'command' && p.command.id === next.commandId)
  expect(final).toBeGreaterThanOrEqual(0)
  pushes.splice(final, 1)
  await expect(s.api.settled(next.commandId, { timeout: 50, interval: 10 })).rejects.toThrow(
    'no final command status was pushed',
  )
})

const fits = '字'.repeat(349_524) + '"'

test('核对：截断要正好装不下下一个字符，保留下来的字不能被覆盖', () => {
  const part = { who: 'agent', text: fits, truncated: true } as const
  const whole = fits + '多'
  expect(() => reassembled([{ ...part, text: fits.slice(0, -2) }], whole)).toThrow()
  expect(() => reassembled([part], fits)).toThrow()
  const changed = '错' + fits.slice(1)
  expect(reassembled([{ ...part, text: changed }], whole) === whole).toBe(false)
})

scene(
  '核对：只截断超过上限的一段，后面的话仍然逐段核对',
  {
    scenario: {
      turns: [[say('m1', fits, '多一个字'), work('t'), say('m1', '接着说'), say('m2', '说完了')]],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    await s.api.finished(id, await s.api.prompt(id, '说一段很长的话'))
    const records = (await s.api.records(id)).filter((r) => r.kind === 'agent_message')
    expect(records.map((r) => r.body.truncated)).toEqual([true, undefined, undefined])
    expect(records[0]!.body.text === fits).toBe(true)
    expect(records.slice(1).map((r) => r.body.text)).toEqual(['接着说', '说完了'])
  },
)
