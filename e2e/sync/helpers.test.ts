// 跨进程测试自己也要经得住这些故障
import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { say } from '../../edge/test/edge-helpers.js'
import { patient } from '../helpers/api.js'
import { checkSaid, complaints } from '../helpers/check.js'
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

scene('核对：冻结的旧连接在中心恢复后才读到断开', {}, async (s) => {
  const { id } = await s.newSession()
  s.link.freeze()
  // 中心发出一条比读缓冲区大的指令，代理等解冻后才读到它后面的关闭。
  const sent = await s.api.prompt(id, '字'.repeat(40_000))
  await s.api.pushed(
    'command',
    (p) => p.command.id === sent.commandId && p.command.status === 'sent',
  )
  await s.restartServer()
  expect(s.link.trace()).not.toContain('closed by the center')
  s.link.restore()
  await s.api.until(s.machineId, 'online')
  expect(s.link.trace()).toContain('closed by the center')
  await s.api.finished(id, sent)
})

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

scene('核对：重订已经成功，取记录时会话被删除', {}, async (s) => {
  const { id } = await s.newSession()
  await s.stopServer()
  const records = s.api.records
  const requests = vi.spyOn(s.api, 'records').mockImplementationOnce(async (sessionId) => {
    await s.api.removeSession(id)
    await s.api.pushed('session_removed', (p) => p.sessionId === id)
    return records(sessionId)
  })
  try {
    await s.startServer()
  } finally {
    requests.mockRestore()
  }
  await s.api.until(s.machineId, 'online')
  expect(s.api.pushes.some((p) => p.type === 'session_removed' && p.sessionId === id)).toBe(true)
  await s.restartServer()
  await s.api.until(s.machineId, 'online')
  const after = s.api.pushes.slice(s.api.connections.at(-1)!.from)
  expect(after.some((p) => p.type === 'session_removed')).toBe(false)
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

test('核对：收到 hello 前的停机警告只允许机器未知且原因完全相符', () => {
  const stop = JSON.stringify({ level: 'INFO', msg: 'the server ends its work' })
  const start = JSON.stringify({ level: 'INFO', msg: 'server listening' })
  const warning = {
    level: 'WARN',
    msg: 'a machine cannot connect',
    reason: 'the server is stopping',
  }
  const beforeHello = { ...warning, machine: 'unknown' }
  const expected = JSON.stringify(beforeHello)
  const others = [
    warning,
    { ...warning, machine: randomUUID() },
    { ...beforeHello, level: 'ERROR' },
    { ...beforeHello, msg: 'a machine has disconnected' },
    { ...beforeHello, reason: 'the server is stopping: EOF' },
  ].map((line) => JSON.stringify(line))
  const lines = [expected, stop, expected, ...others, start, expected]
  expect(complaints(lines.join('\n'), [])).toEqual([expected, ...others, expected])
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

  // 快照也是终态。重连后不能再收到同一条的非终态。
  const saved = await s.api.settled(sent.commandId)
  const inserted = s.api.pushes.length
  s.api.pushes.push({ type: 'command', command: { ...saved, status: 'sent' } })
  await expect(s.api.settled(sent.commandId, { timeout: 50, interval: 10 })).rejects.toThrow(
    'a command changed after its final status',
  )
  s.api.pushes.splice(inserted, 1)

  // 恢复后故意丢掉一条推送。即使数据库里有结果也不能算收到。
  await s.api.until(s.machineId, 'online')
  const next = await s.api.prompt(id, '中心恢复后发的')
  await s.api.finished(id, next)
  const pushes = s.api.pushes
  const final = pushes.findLastIndex((p) => p.type === 'command' && p.command.id === next.commandId)
  expect(final).toBeGreaterThanOrEqual(0)
  const [removed] = pushes.splice(final, 1)
  await expect(s.api.settled(next.commandId, { timeout: 50, interval: 10 })).rejects.toThrow(
    'no final command status was pushed',
  )
  pushes.splice(final, 0, removed!)
})

scene('核对：重连快照中的非终态指令不能算作结果', {}, async (s) => {
  const closed = s.api.closed()
  s.api.close()
  await closed
  const id = randomUUID()
  const recover = () =>
    Promise.resolve([{ id, kind: 'check_dir', sessionId: null, status: 'sent' } as const])
  await expect(s.api.connect(recover)).rejects.toThrow('a stored command is not final')
  await expect(s.api.settled(id, { timeout: 50, interval: 10 })).rejects.toThrow(
    'no final command status was pushed',
  )
})

scene('核对：正常重启不能用快照替代已收到的指令终态，也不接受终态倒退', {}, async (s) => {
  const { id } = await s.newSession()
  const sent = await s.api.prompt(id, '正常停止前发的')
  await s.api.finished(id, sent)
  await s.restartServer()
  const { pushes } = s.api
  const final = pushes.findLastIndex((p) => p.type === 'command' && p.command.id === sent.commandId)
  const [removed] = pushes.splice(final, 1)
  const settled = () => s.api.settled(sent.commandId, { timeout: 50, interval: 10 })
  await expect(settled()).rejects.toThrow('no final command status was pushed')
  pushes.splice(final, 0, removed!)
  const inserted = pushes.length
  pushes.push({
    type: 'command',
    command: { ...s.api.statuses(sent.commandId).at(-1)!, status: 'sent' },
  })
  await expect(settled()).rejects.toThrow('a command changed after its final status')
  pushes.splice(inserted, 1)
})

const fits = '字'.repeat(349_524) + '"'
const agent = (text: string, messageId = 'm') => ({ who: 'agent' as const, messageId, text })
const truncated = { ...agent(fits), truncated: true as const }

scene(
  '核对：已有工具的进度更新不打断同一条消息',
  {
    scenario: {
      turns: [
        [
          { do: 'tool', id: 't', kind: 'execute', titles: ['准备查看'] },
          say('m', '甲'),
          { do: 'tool', id: 't', kind: 'execute', titles: ['正在查看'] },
          say('m', '乙'),
          work('t'),
        ],
      ],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    await s.api.finished(id, await s.api.prompt(id, '报告进度'))
    expect(await s.api.texts(id)).toEqual(['甲乙'])
  },
)

scene(
  '核对：同一编号跨回合继续分段',
  { scenario: { turns: [[say('m', '甲')], [say('m', '乙'), work('t'), say('m', '丙')]] } },
  async (s) => {
    const { id } = await s.newSession()
    await s.api.finished(id, await s.api.prompt(id, '第一回合'))
    await s.api.finished(id, await s.api.prompt(id, '第二回合'))
    const messages = (await s.api.records(id)).flatMap((r) =>
      r.kind === 'agent_message' ? [r.messageId] : [],
    )
    expect(messages).toEqual(['m', 'm#2', 'm#3'])
  },
)

test.each(['', '几个字'])('核对：截断后下一段不能消失或只剩尾巴（%#）', (rest) => {
  const shown = rest ? [truncated, agent(rest, 'm#2')] : [truncated]
  const full = [agent(fits + '截断的部分'), agent('最后几个字')]
  expect(() => checkSaid(shown, full)).toThrow()
})

test('核对：连续截断且文字重复，中间缺一段也能发现', () => {
  const full = [agent(fits + '重复'), agent('重复'), agent(fits + '重复'), agent('重复')]
  const shown = [
    truncated,
    agent('重复', 'm#2'),
    { ...truncated, messageId: 'm#3' },
    agent('重复', 'm#4'),
  ]
  checkSaid(shown, full)
  shown.splice(1, 1)
  expect(() => checkSaid(shown, full)).toThrow()
})

test('核对：恢复时同一编号的余下几段可以合并，仍要完整', () => {
  const full = [agent('甲'), agent('乙'), agent('丙')]
  const merged = { ...agent('乙丙', 'm#2'), interrupted: true }
  checkSaid([full[0]!, merged], full)
  expect(() => checkSaid([full[0]!, { ...merged, text: '乙' }], full)).toThrow()
  expect(() => checkSaid([full[0]!, { ...merged, interrupted: false }], full)).toThrow()
})

test('核对：截断要正好装不下下一个字符，保留下来的字不能被覆盖', () => {
  const full = [agent(fits + '多')]
  expect(() => checkSaid([{ ...truncated, text: fits.slice(0, -2) }], full)).toThrow()
  expect(() => checkSaid([truncated], [agent(fits)])).toThrow()
  const changed = '错' + fits.slice(1)
  expect(() => checkSaid([{ ...truncated, text: changed }], full)).toThrow()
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
