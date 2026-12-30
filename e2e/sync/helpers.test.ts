// 跨进程测试自己也要经得住这些故障
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { expect, test, vi, type TestContext } from 'vitest'
import { WebSocketServer } from 'ws'
import type { CenterToWeb } from '@nerveagents/protocol'
import { say } from '../../edge/test/edge-helpers.js'
import { createApi, patient } from '../helpers/api.js'
import { checkLogs, checkSaid, complaints } from '../helpers/check.js'
import { explain, keepPush, keepScenario, redact } from '../helpers/report.js'
import { scene, work } from '../helpers/stack.js'

/** 让测试决定中心如何拒绝请求、发出不合定义的推送 */
async function browser({ onTestFinished }: TestContext, handle: RequestListener) {
  const server = createServer(handle)
  const hub = new WebSocketServer({ server })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const errors: Error[] = []
  const secrets = new Set<string>()
  const api = createApi(url, (error) => errors.push(error), secrets)
  onTestFinished(async () => {
    api.close()
    hub.close()
    server.close()
    await once(server, 'close')
  })
  return { api, errors, hub, secrets }
}

test('核对：不合定义的推送不能进记录，失败报告仍看得到原错和步骤', async (ctx) => {
  const dir = await mkdtemp(join(tmpdir(), 'report-'))
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const { api, errors, hub, secrets } = await browser(ctx, (_, res) => res.end('{"items":[]}'))
  const marker = randomUUID()
  hub.on('connection', (peer) => {
    peer.send('{"type":"record"}')
    peer.send(`[${marker}`)
    peer.send(
      JSON.stringify({
        type: 'live',
        sessionId: '1',
        turnId: '1',
        event: { kind: 'message_delta', messageId: '1', offset: 0, text: marker },
      }),
    )
  })
  await api.connect()
  await api.pushed('live')
  expect(errors.length).toBe(2)
  expect(errors[1]?.message.includes('not JSON')).toBe(true)
  expect(errors[1]?.message.includes(marker.slice(0, 8))).toBe(false)
  expect(api.pushes.length).toBe(1)
  expect(secrets.has(marker)).toBe(true)
  // 即使核对时发现内存里的数据已经坏了，也不能用读报告的异常覆盖原错
  api.pushes.push({ type: 'record' } as never)
  const report = () => {
    throw new TypeError('broken record')
  }
  const stack = { api, secrets, report }
  const result = await explain(errors[0], 'random 44', stack, ['cut'], dir)
  expect(result.message.includes('a pushed message is not a CenterToWeb')).toBe(true)
  expect(result.message.includes('random 44\ncut')).toBe(true)
})

const offline = {
  question: randomUUID(),
  title: randomUUID(),
  part: randomUUID(),
  tool: randomUUID(),
  failure: randomUUID(),
}

scene(
  '核对：断线时还没有传来的剧本内容也不能进失败报告',
  {
    scenario: {
      byPrompt: {
        [offline.question]: [
          { do: 'title', title: offline.title },
          { do: 'message', id: 'm1', parts: [offline.part] },
          { do: 'tool', id: 't1', kind: 'execute', titles: [offline.tool] },
          { do: 'fail', message: offline.failure },
        ],
      },
    },
  },
  async (s) => {
    const values = Object.values(offline)
    const stderr = vi.spyOn(s.edge, 'stderr').mockReturnValue(`edge stopped: ${values.join(' ')}`)
    try {
      const report = s.report()
      expect(values.some((value) => report.includes(value))).toBe(false)
      expect(report.includes('edge stopped')).toBe(true)
      expect(() => checkLogs(s, [])).toThrow('something private is in a log')
    } finally {
      stderr.mockRestore()
    }
  },
)

scene('核对：失败报告隐去凭证，核对日志仍能发现泄露', {}, async (s) => {
  const { id } = await s.newSession()
  const prompt = randomUUID()
  await s.api.finished(id, await s.api.prompt(id, prompt))
  const secret = randomUUID()
  s.secrets.add(secret)
  const stderr = vi.spyOn(s.edge, 'stderr').mockReturnValue(`edge stopped: ${secret} ${prompt}`)
  try {
    const report = s.report()
    expect(report.includes(secret) || report.includes(prompt)).toBe(false)
    expect(report.includes('edge stopped')).toBe(true)
    expect(s.written().includes(secret)).toBe(true)
  } finally {
    stderr.mockRestore()
  }
})

test('核对：失败报告隐去没收到推送的请求和从历史记录补到的内容', async (ctx) => {
  const path = `/${randomUUID()}`
  const code = randomUUID()
  const current = randomUUID()
  const changed = randomUUID()
  const prompt = randomUUID()
  const title = randomUUID()
  const text = randomUUID()
  const at = new Date(0).toISOString()
  const record = { id: 1, at, turnId: '1', kind: 'agent_message', messageId: '1', body: { text } }
  const { api, secrets } = await browser(ctx, (req, res) => {
    if (req.url?.endsWith('/records')) {
      res.end(JSON.stringify({ records: [record], hasMore: false }))
    } else {
      res.statusCode = 400
      res.end(JSON.stringify({ error: { code: 'invalid_request', message: 'refused' } }))
    }
  })
  for (const request of [
    () => api.createProject('1', path),
    () => api.enroll(code),
    () => api.changePassword(current, changed),
    () => api.prompt('1', prompt),
    () => api.rename('1', title),
  ])
    await expect(request()).rejects.toThrow('invalid_request')
  await api.records('1')
  const markers = [path, code, current, changed, prompt, title, text]
  const report = redact(markers.join(' '), secrets)
  expect(markers.some((value) => report.includes(value))).toBe(false)
  for (const value of markers) {
    const written = () => JSON.stringify({ level: 'INFO', msg: value })
    expect(() => checkLogs({ written, secrets, warnings: [] }, [])).toThrow('something private')
  }
})

test('核对：收到概览前，故障报告也遮盖多行命令的每一行', () => {
  const lines = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  const secrets = new Set<string>()
  keepScenario(secrets, {
    turns: [
      [
        {
          do: 'tool',
          id: 'command',
          kind: 'execute',
          titles: [],
          command: { command: lines.slice(0, 2).join('\r\n'), cwd: '.' },
          wire: { rawInput: { command: lines.slice(2).join('\n') } },
        },
      ],
    ],
  })
  const report = redact(lines.join(' '), secrets)
  expect(lines.some((line) => report.includes(line))).toBe(false)
})

test('核对：失败报告隐去片段、回合说明、标题和审批详情，短消息不会抹掉整个报错', () => {
  const title = randomUUID()
  const command = randomUUID()
  const cwd = randomUUID()
  const delta = randomUUID()
  const message = randomUUID()
  const body = {
    approvalId: '1',
    toolKind: 'execute',
    title,
    detail: { command, cwd },
    options: [],
    state: { status: 'pending' as const },
  }
  const record = { id: 1, turnId: '1', at: '' }
  const values = [title, command, cwd, delta, message]
  const pushes: CenterToWeb[] = [
    {
      type: 'live',
      sessionId: '1',
      turnId: '1',
      event: { kind: 'message_delta', messageId: '1', offset: 0, text: delta },
    },
    {
      type: 'record',
      sessionId: '1',
      record: { ...record, kind: 'turn_end', body: { reason: 'failed', message } },
    },
    { type: 'record', sessionId: '1', record: { ...record, kind: 'approval', body } },
    {
      type: 'record',
      sessionId: '1',
      record: { ...record, kind: 'user_message', body: { text: 'a' } },
    },
  ]
  const secrets = new Set<string>()
  for (const push of pushes) keepPush(secrets, push)
  const text = redact(`a command failed: "a" ${values.join(' ')}`, secrets)
  expect(values.some((value) => text.includes(value)) || text.includes('"a"')).toBe(false)
  expect(text.includes('a command failed')).toBe(true)
  const check = (msg: string) =>
    checkLogs(
      {
        written: () => JSON.stringify({ level: 'INFO', msg }),
        secrets,
        warnings: [],
      },
      ['a'],
    )
  check('a command failed')
  for (const value of [...values, 'a']) expect(() => check(value)).toThrow('something private')
})

test('核对：失败报告在文件和报错里都保留种子、步骤和原因，隐去凭证', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'report-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const first = randomUUID()
  const second = randomUUID()
  const quoted = `${first}"\n${second}`
  const secrets = new Set([first, first + second, quoted])
  const report = () => `edge → center  hello\n${first + second} ${first} ${JSON.stringify(quoted)}`
  const error = new Error(`lost connection ${first}`, {
    cause: new Error(`closed ${first + second}`),
  })
  // 断言失败时 Vitest 还会单独打印原始值
  Object.assign(error, { actual: first, expected: first + second })
  const steps = ['1 cut', `2 restore ${first}`]
  const result = await explain(error, `random 42 ${first}`, { secrets, report }, steps, dir)
  const [file] = await readdir(dir)
  const saved = await readFile(join(dir, file!), 'utf8')
  for (const text of [file!, saved, inspect(result, { depth: null }), result.message]) {
    expect(text.includes(first) || text.includes(second)).toBe(false)
  }
  for (const text of [saved, result.message]) {
    expect(text.includes('random 42')).toBe(true)
    expect(text.includes('1 cut\n2 restore')).toBe(true)
    expect(text.includes('lost connection')).toBe(true)
    expect(text.includes('closed')).toBe(true)
  }
  expect(saved.includes('edge → center  hello')).toBe(true)
  expect(result.message.includes(file!)).toBe(true)
  expect(result.stack?.includes('helpers.test.ts')).toBe(true)
})

test('核对：失败报告写不进去时仍看得到原因和触发步骤', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'report-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const secret = randomUUID()
  const path = join(dir, secret)
  await writeFile(path, '')
  const stack = { secrets: new Set([secret]), report: () => '' }
  const error = await explain(`timeout ${secret}`, 'random 43', stack, ['freeze'], path)
  expect(inspect(error).includes(secret)).toBe(false)
  expect(error.message.includes('timeout')).toBe(true)
  expect(error.message.includes('random 43')).toBe(true)
  expect(error.message.includes('freeze')).toBe(true)
  expect(error.message.includes('经过没有写成')).toBe(true)
})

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
  // 故意拒收了整份重连快照。重新建立一次完整订阅，否则中途的机器探测没有基线。
  const rejected = s.api.closed()
  s.api.close()
  await rejected
  await s.api.connect()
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
