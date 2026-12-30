// 设计第 13 节的“同步的正确性”，一行一个测试。后面是表里没有、但两边各测各的时候测不到的
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CenterToEdge, EdgeToCenter } from '@nerveagents/protocol'
import { expect, vi } from 'vitest'
import { adaptersOf } from '../../edge/test/driver/helpers.js'
import { gate, NEVER, say, stateDir } from '../../edge/test/edge-helpers.js'
import { patient } from '../helpers/api.js'
import { scene, work, type Stack } from '../helpers/stack.js'

/** 要等 30 秒才放弃的事，和离线久了以后隔得最远的一次重连 */
const long = { timeout: 45_000, interval: 100 }

/** 等到 agent 自己的历史里有了这句话 */
const remembers = (s: Stack, text: string) =>
  vi.waitFor(async () => {
    const dir = join(s.agent.dir, 'state/sessions')
    const files = (await readdir(dir)).filter((name) => name.endsWith('.json'))
    const all = await Promise.all(files.map((name) => readFile(join(dir, name), 'utf8')))
    expect(all.some((history) => history.includes(text))).toBe(true)
  }, patient)

/** 等到回合的结尾进了暂存，或者已经到了中心。日志说结束了的时候，它可能还没写进去 */
const stored = (s: Stack, id: string, turnId: string) =>
  vi.waitFor(async () => {
    const spool = await readFile(stateDir(s.config, 'spool', `${id}.jsonl`), 'utf8')
    const isEnd = (line: string) => line.includes('"turn_end"') && line.includes(turnId)
    if (!spool.split('\n').some(isEnd)) {
      expect((await s.api.records(id)).at(-1)).toMatchObject({ turnId, kind: 'turn_end' })
    }
  }, patient)

const talkative = {
  turns: [
    [
      say('m1', '断线之前说的'),
      work('t1'),
      gate('go'),
      say('m2', '后来说的'),
      work('t2'),
      say('m3', '最后说的'),
    ],
  ],
}
// 一轮可能先上报跟踪标记或状态，按内容选择要切断的那一批，不能假定批数。
const batchHas =
  (s: Stack, kind: 'agent_message' | 'turn_end') => (ack: CenterToEdge | EdgeToCenter) =>
    ack.type === 'records_ack' &&
    s.link
      .passed('edge', 'records')
      .some(({ records }) => records.some((r) => r.kind === kind && r.seq <= ack.ackedSeq))
const ALL = ['断线之前说的', '后来说的', '最后说的']

scene('断线期间 agent 产生了若干条记录', { scenario: talkative }, async (s) => {
  const { id } = await s.newSession()
  const cut = s.link.cutAfter('center', 'records_ack', batchHas(s, 'agent_message'))
  const { turnId } = await s.api.prompt(id, '开始干活')
  await cut
  // 确认过的，中心就已经存好了
  expect(await s.api.texts(id)).toEqual(ALL.slice(0, 1))
  await s.open('go')
  await s.logged('turn ended')
  expect((await s.api.session(id)).currentTurn).toMatchObject({ id: turnId, status: 'running' })
  expect(await s.api.texts(id)).toEqual(ALL.slice(0, 1))

  s.link.restore()
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  expect(await s.api.texts(id)).toEqual(ALL)
})

scene('中心已入库但确认消息没送到边缘，边缘重发', { scenario: talkative }, async (s) => {
  const { id } = await s.newSession()
  const cut = s.link.cutBefore('center', 'records_ack', batchHas(s, 'agent_message'))
  const { turnId } = await s.api.prompt(id, '开始干活')
  await cut
  expect(await s.api.texts(id)).toEqual(ALL.slice(0, 1))
  const sent = s.link.passed('edge', 'records')
  const last = s.link.passed('center', 'records_ack').at(-1)?.ackedSeq ?? 0
  const first = sent.flatMap((b) => b.records).filter((r) => r.seq > last)
  expect(first.some((r) => r.kind === 'agent_message')).toBe(true)

  s.link.restore()
  await vi.waitFor(() => {
    const resent = s.link
      .passed('edge', 'records')
      .slice(sent.length)
      .flatMap((batch) => batch.records)
    expect(resent.slice(0, first.length)).toEqual(first)
  }, patient)
  await s.open('go')
  await s.api.ended(id, turnId)
  expect(await s.api.texts(id)).toEqual(ALL)
})

scene('边缘在“已暂存、未发送”时重启', { scenario: talkative }, async (s) => {
  const { id } = await s.newSession()
  await s.open('go')
  const cut = s.link.cutBefore('edge', 'records')
  const { turnId } = await s.api.prompt(id, '开始干活')
  await cut
  await stored(s, id, turnId)
  expect(await s.api.texts(id)).toEqual([])

  await s.killEdge()
  s.link.restore()
  await s.startEdge()
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  expect(await s.api.texts(id)).toEqual(ALL)
})

scene(
  '边缘在回合进行中重启',
  { scenario: { turns: [[...talkative.turns[0]!, work('t3'), NEVER]] } },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId, commandId } = await s.api.prompt(id, '开始干活')
    await s.api.shows(id, ALL.slice(0, 1))
    await s.api.settled(commandId)
    // 边缘程序停住，agent 接着说：它来不及知道的，只有重放里有
    s.edge.child.kill('SIGSTOP')
    await s.open('go')
    await remembers(s, ALL[2]!)
    await s.killEdge()

    const previous = s.link.passed('edge', 'records').flatMap((m) => m.records)
    const saved = previous.find((r) => r.kind === 'agent_message' && r.nativeId === 'm1')!
    const before = s.link.passed('edge', 'records').length
    await s.startEdge()
    expect((await s.api.ended(id, turnId)).reason).toBe('interrupted')
    expect(await s.api.texts(id)).toEqual(ALL)
    // 未确认批次允许按原序号补传。重放不能为已确认的前缀另占一个序号。
    const additions = s.link
      .passed('edge', 'records')
      .slice(before)
      .flatMap((m) => m.records)
      .flatMap((r) => (r.kind === 'agent_message' && r.seq > saved.seq ? [r.nativeId] : []))
    expect(additions).toEqual(['m2', 'm3'])
    // 会话还能接着用
    const next = await s.api.prompt(id, '继续')
    expect((await s.api.ended(id, next.turnId)).reason).toBe('completed')
    expect(await s.api.texts(id)).toEqual([...ALL, 'Done.'])
  },
)

scene('同一条指令被投递两次', {}, async (s) => {
  const { id } = await s.newSession()
  // 紧接着又来一次，那时还在做
  s.link.repeatNext('center', 'command')
  const first = await s.api.prompt(id, '第一件事')
  await s.api.finished(id, first)
  // 做完了又来一次
  s.link.repeatNext('center', 'command', 'command_result')
  const second = await s.api.prompt(id, '第二件事')
  await s.api.finished(id, second)

  const results = () =>
    s.link.passed('edge', 'command_result').filter((m) => m.commandId === second.commandId)
  await vi.waitFor(() => expect(results()).toHaveLength(2), patient)
  expect(results()[0]).toMatchObject({ ok: true })
  expect(results()[1]).toEqual(results()[0])
  for (const { commandId } of [first, second]) {
    expect(await s.api.settled(commandId)).toMatchObject({ status: 'done' })
  }
  expect(await s.api.texts(id)).toEqual(['Done.', 'Done.'])
})

scene('重连后收紧了权限，补发消息不能把权限改回去', {}, async (s) => {
  const { id } = await s.newSession({ mode: 'agent' })
  await s.api.finished(id, await s.api.prompt(id, '开始干活'))
  const cut = s.link.cutBefore('center', 'command')
  const next = await s.api.prompt(id, '断线前发出的消息')
  await cut
  await vi.waitFor(
    () => expect(s.api.statuses(next.commandId).at(-1)?.status).toBe('unknown'),
    patient,
  )

  // 中心已经认为机器在线，但还不知道这条消息没到。另一个页面在这时收紧权限。
  let paused = false
  s.link.changeNext('center', 'commands_pending', (m) => {
    s.link.freeze()
    paused = true
    return m
  })
  s.link.restore()
  await vi.waitFor(() => expect(paused).toBe(true), patient)
  await s.api.until(s.machineId, 'online')
  const changed = s.api.setOption(id, 'mode', 'read-only')
  changed.catch(() => {}) // 在放行前失败，也不能漏掉请求的错误
  try {
    await s.api.pushed(
      'command',
      ({ command }) => command.kind === 'set_option' && command.status === 'sent',
    )
  } finally {
    s.link.restore()
  }
  expect((await changed).chosenOptions.mode).toBe('read-only')
  expect((await s.api.finished(id, next)).reason).toBe('completed')
  const sent = s.link.passed('center', 'command').filter((c) => c.commandId === next.commandId)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ params: { options: { mode: 'read-only' } } })
  expect((await s.api.session(id)).chosenOptions.mode).toBe('read-only')
})

scene('指令还没到边缘，连接就断开，期限内恢复', {}, async (s) => {
  const { id } = await s.newSession()
  const cut = s.link.cutBefore('center', 'command')
  const { turnId, commandId } = await s.api.prompt(id, '开始干活')
  await cut
  await vi.waitFor(() => expect(s.api.statuses(commandId).at(-1)?.status).toBe('unknown'), patient)

  s.link.restore()
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  expect(await s.api.settled(commandId)).toMatchObject({ status: 'done' })
  const sent = s.link.passed('center', 'command').filter((m) => m.commandId === commandId)
  expect(sent).toHaveLength(1)
})

scene('指令还没到边缘，连接就断开，过了期限才恢复', {}, async (s) => {
  const { id } = await s.newSession()
  const cut = s.link.cutBefore('center', 'command')
  const { turnId, commandId } = await s.api.prompt(id, '开始干活')
  await cut
  await vi.waitFor(async () => {
    const query = `SELECT to_json(now() > deadline_at) FROM command WHERE id = '${commandId}'`
    expect(await s.sql(query)).toEqual([true])
  }, long)

  s.link.restore()
  expect(await s.api.settled(commandId, long)).toMatchObject({
    ...{ status: 'undelivered', error: { code: 'command_undelivered' } },
  })
  expect((await s.api.ended(id, turnId)).reason).toBe('failed')
  expect((await s.api.recorded(id, 'notice')).body.code).toBe('command_undelivered')
  expect(await s.agent.log()).not.toContainEqual(
    expect.objectContaining({ method: 'session/prompt' }),
  )
})

scene('指令已被边缘执行，结果没送回，连接断开后恢复', {}, async (s) => {
  const { id } = await s.newSession()
  for (const text of ['第一件事', '第二件事', '第三件事']) {
    // 一次是刚收到就断开，两次是结果要送回来的时候
    const cut =
      text === '第一件事'
        ? s.link.cutAfter('center', 'command')
        : s.link.cutBefore('edge', 'command_result')
    const { turnId, commandId } = await s.api.prompt(id, text)
    await cut
    await vi.waitFor(
      () => expect(s.api.statuses(commandId).at(-1)?.status).toBe('unknown'),
      patient,
    )
    await stored(s, id, turnId)
    if (text === '第三件事') {
      // 做过了什么，重启之后也记得
      await s.killEdge()
      await s.startEdge()
    }

    s.link.restore()
    expect(await s.api.settled(commandId)).toMatchObject({ status: 'done' })
    expect((await s.api.ended(id, turnId)).reason).toBe('completed')
    const answers = s.link.passed('edge', 'commands_state').flatMap((m) => m.seen)
    expect(answers).toContainEqual(expect.objectContaining({ commandId, ok: true }))
  }
  expect(await s.api.texts(id)).toEqual(['Done.', 'Done.', 'Done.'])
})

scene('中心重启', { scenario: talkative }, async (s) => {
  const { id } = await s.newSession()
  const { turnId, commandId } = await s.api.prompt(id, '开始干活')
  await s.api.shows(id, ALL.slice(0, 1))
  await s.api.settled(commandId)
  await s.stopServer()
  await s.open('go')
  await s.logged('turn ended')

  await s.startServer()
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  expect(await s.api.texts(id)).toEqual(ALL)
  // 指令的结果还没送到，又重启一次
  const cut = s.link.cutBefore('edge', 'command_result')
  const next = await s.api.prompt(id, '继续')
  await cut
  await s.restartServer()
  s.link.restore()
  expect(await s.api.settled(next.commandId)).toMatchObject({ status: 'done' })
  expect((await s.api.ended(id, next.turnId)).reason).toBe('completed')
})

scene('中心启动时先把未完成的指令标为结果未知，不等机器连回来', {}, async (s) => {
  const { id } = await s.newSession()
  s.link.freeze()
  const sent = await s.api.prompt(id, '重连之前的指令')
  const status = () =>
    s.sql<string>(`SELECT to_json(status) FROM command WHERE id = '${sent.commandId}'`)
  await vi.waitFor(async () => expect(await status()).toEqual(['sent']), patient)
  // 强制停止，中心没有机会处理断线。恢复网络前，重连时的对账帮不上忙。
  await s.killServer()
  s.link.cut()
  expect(await status()).toEqual(['sent'])
  await s.startServer()
  expect(await status()).toEqual(['unknown'])
  s.link.restore()
  expect((await s.api.finished(id, sent)).reason).toBe('completed')
})

// ---- 表里没有的 ----

/** 两边都自己断开，先看到哪一边的都行 */
const eitherEnd = expect.stringMatching(/^closed by the (edge|center) \(1006\)$/) as unknown

scene('连接没断但不再有动静', { scenario: talkative, ends: [eitherEnd] }, async (s) => {
  const { id } = await s.newSession()
  const { turnId } = await s.api.prompt(id, '开始干活')
  await s.api.shows(id, ALL.slice(0, 1))
  const began = performance.now()
  s.link.freeze()
  await s.open('go')
  const edge = vi.waitFor(() => {
    const problems = s.edge.logs().map((line) => line['problem'])
    expect(problems).toContainEqual(expect.stringContaining('nothing was heard'))
    return performance.now() - began
  }, long)
  // 代理这时不传断开的消息，中心只能自己发现
  const center = vi.waitFor(async () => {
    expect((await s.api.machine(s.machineId)).status).toBe('offline')
    return performance.now() - began
  }, long)
  const noticed = await Promise.all([edge, center])
  expect(Math.max(...noticed)).toBeLessThan(32_000)
  // 最后一次动静是十秒之内的事，所以也不能比这更早
  expect(Math.min(...noticed)).toBeGreaterThan(19_000)

  s.link.restore()
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  expect(await s.api.texts(id)).toEqual(ALL)
})

scene('中心在回合进行中被杀', { scenario: talkative }, async (s) => {
  const { id } = await s.newSession()
  const { turnId, commandId } = await s.api.prompt(id, '开始干活')
  await s.api.shows(id, ALL.slice(0, 1))
  await s.api.settled(commandId)
  await s.killServer()
  await s.open('go')
  await s.logged('turn ended')

  await s.startServer()
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  expect(await s.api.texts(id)).toEqual(ALL)
  const next = await s.api.prompt(id, '继续')
  expect((await s.api.finished(id, next)).reason).toBe('completed')
})

scene('指令还在做的时候，连接断开又恢复', {}, async (s) => {
  const { id } = await s.newSession()
  await s.api.finished(id, await s.api.prompt(id, '开始干活'))
  // 适配器停住，指令就一直做不完
  const adapter = await vi.waitFor(async () => {
    // 检测用的那个可能还没退出
    const pids = await adaptersOf(s.agent)
    expect(pids).toHaveLength(1)
    return pids[0]!
  }, patient)
  process.kill(adapter, 'SIGSTOP')
  try {
    const cut = s.link.cutAfter('center', 'command')
    const changed = s.api.setOption(id, 'model', 'fake-small')
    changed.catch(() => {}) // 前面没通过的话，没有人等它
    await cut
    s.link.restore()
    const states = () => s.link.passed('edge', 'commands_state').flatMap(({ running }) => running)
    await vi.waitFor(() => expect(states()).toHaveLength(1), patient)
    const [commandId] = states()
    expect(s.api.statuses(commandId!).at(-1)?.status).not.toBe('done')

    process.kill(adapter, 'SIGCONT')
    expect((await changed).options?.model?.current).toBe('fake-small')
    const sent = s.link.passed('center', 'command').filter((m) => m.commandId === commandId)
    expect(sent).toHaveLength(1)
  } finally {
    process.kill(adapter, 'SIGCONT')
  }
})

const PAGES = Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 页${'字'.repeat(170_000)}`)

scene(
  '有人看着的会话，重连后要补发很多记录',
  {
    scenario: {
      turns: [
        [
          ...[say('m0', '断线之前说的'), work('t0'), gate('go')],
          ...PAGES.map((page, i) => say(`p${i}`, page)),
          ...[work('t1'), say('last', '说到一半'), gate('on'), say('last', '，说完了')],
        ],
      ],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '写一本书')
    await s.api.shows(id, ['断线之前说的'])
    s.link.cut()
    await s.open('go')
    await remembers(s, PAGES.at(-1)!)

    s.link.restore()
    // 补发的时候实时内容要让路，补完了从头报一遍
    const { event } = await s.api.pushed('live', ({ event }) => {
      return event.kind === 'message_delta' && event.messageId === 'last'
    })
    expect(event).toMatchObject({ offset: 0, text: '说到一半' })
    await s.api.shows(id, ['断线之前说的', ...PAGES])
    const trace = s.link.trace()
    expect(trace.lastIndexOf('watch')).toBeLessThan(trace.lastIndexOf('records\n'))

    // 会话还开着，每次重连都要再报一遍标题和选项
    const reports = s.link.passed('edge', 'session_info').length
    s.link.cut()
    s.link.restore()
    await vi.waitFor(() => {
      expect(s.link.passed('edge', 'session_info')).toHaveLength(reports + 1)
    }, patient)
    await s.open('on')
    expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  },
)

scene(
  '边缘被杀时，一条消息正好被工具调用隔成两段',
  {
    scenario: {
      turns: [
        [say('m1', '前一半'), work('t1'), gate('go'), say('m1', '后一半'), work('t2'), NEVER],
      ],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '开始干活')
    await s.api.shows(id, ['前一半'])
    await vi.waitFor(async () => {
      const history = await s.api.history(id)
      expect(history.records.find((row) => row.kind === 'segment')?.body).toMatchObject({
        calls: 1,
        succeeded: 1,
      })
    }, patient)
    s.edge.child.kill('SIGSTOP')
    await s.open('go')
    await remembers(s, '前一半后一半')
    await remembers(s, '"toolCallId":"t2"')
    await s.killEdge()

    await s.startEdge()
    expect((await s.api.ended(id, turnId)).reason).toBe('interrupted')
    const messages = (await s.api.records(id)).flatMap((r) =>
      r.kind === 'agent_message' ? [[r.messageId, r.body.text]] : [],
    )
    expect(messages).toEqual([
      ['m1', '前一半'],
      ['m1#2', '后一半'],
    ])
    const page = await s.api.history(id)
    expect(page.turns).toMatchObject([{ turnId, body: { coverage: 'complete' } }])
    expect(page.records.map((r) => r.kind)).toEqual([
      'user_message',
      'agent_message',
      'segment',
      'agent_message',
      'segment',
      'turn_end',
    ])
    for (const row of page.records) {
      if (row.kind !== 'segment') continue
      expect(row.body).toMatchObject({ calls: 1, succeeded: 1 })
    }
  },
)

scene(
  '回合的结尾发出去了、还没确认时，边缘被杀',
  { scenario: { turns: [[say('m1', '先说一句'), work('t1'), gate('go')]] } },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '开始干活')
    await s.api.shows(id, ['先说一句'])
    const cut = s.link.cutBefore('center', 'records_ack', batchHas(s, 'turn_end'))
    await s.open('go')
    await cut
    await s.killEdge()

    s.link.restore()
    await s.startEdge()
    const end = s.link
      .passed('edge', 'records')
      .flatMap((b) => b.records)
      .find((r) => r.kind === 'turn_end')!
    await vi.waitFor(
      () => expect(s.link.passed('center', 'records_ack').at(-1)?.ackedSeq).toBe(end.seq),
      patient,
    )
    expect(
      s.link
        .passed('edge', 'records')
        .flatMap((b) => b.records)
        .filter((r) => r.kind === 'turn_end'),
    ).toEqual([end, end])
    expect((await s.api.ended(id, turnId)).reason).toBe('completed')
    expect(await s.api.texts(id)).toEqual(['先说一句'])
  },
)
