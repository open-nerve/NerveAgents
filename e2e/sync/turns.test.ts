// 设计第 13 节的“回合和审批”，一行一个测试
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, vi } from 'vitest'
import type { ApprovalBody, OptionId } from '@nerveagents/protocol'
import { adaptersOf, alive, commandPids } from '../../edge/test/driver/helpers.js'
import { gate, NEVER, say } from '../../edge/test/edge-helpers.js'
import type { Step } from '../../edge/test/fake-agent/scenario.js'
import { patient, refusal } from '../helpers/api.js'
import { scene, work, type Stack } from '../helpers/stack.js'

const tool = (id: string): Step => ({ do: 'tool', id, kind: 'execute', titles: ['删除目录'] })
const ask = (toolId: string): Step => ({ do: 'permission', toolId, title: '删除目录' })

/** 等到有这么多个审批，返回最后一个 */
const approval = (s: Stack, id: string, count = 1): Promise<ApprovalBody> =>
  vi.waitFor(async () => {
    const all = (await s.api.records(id)).flatMap((r) => (r.kind === 'approval' ? [r.body] : []))
    expect(all).toHaveLength(count)
    return all.at(-1)!
  }, patient)

/** agent 收到过的对审批的回答 */
const answers = async (s: Stack) =>
  (await s.agent.log())
    .filter(({ kind, method }) => kind === 'response' && method === 'session/request_permission')
    .map(({ result }) => (result as { outcome: object }).outcome)

const promptsSeen = async (s: Stack) =>
  (await s.agent.log()).filter(({ method }) => method === 'session/prompt').length

scene(
  '正常完成一个带工具调用的回合',
  {
    scenario: {
      turns: [
        [
          { do: 'title', title: '目录里有什么' },
          ...[say('m1', '先看', '一下目录'), work('t1'), say('m2', '看完了')],
        ],
      ],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '看看这个目录')
    const usage = { inputTokens: 20, outputTokens: 10, totalTokens: 30 }
    expect(await s.api.ended(id, turnId)).toMatchObject({ reason: 'completed', usage })
    const kinds = (await s.api.records(id)).map((record) => record.kind)
    expect(kinds).toEqual(['user_message', 'agent_message', 'agent_message', 'turn_end'])
    expect(await s.api.texts(id)).toEqual(['先看一下目录', '看完了'])
    const page = await s.api.history(id)
    expect(page.records.map((row) => row.kind)).toEqual([
      'user_message',
      'agent_message',
      'segment',
      'agent_message',
      'turn_end',
    ])
    const segment = page.records[2]!
    expect(segment.body).toMatchObject({ calls: 1, succeeded: 1 })
    const members = await s.api.members(id, segment.recordId, page.epoch)
    expect(members.records).toMatchObject([
      { kind: 'tool_call', turnId, body: { summary: { status: 'succeeded' } } },
    ])
    expect(JSON.stringify(members)).not.toContain('查看文件')
    // 实时推送只带正文增量，工具记录从历史读。
    await vi.waitFor(() => {
      const live = s.api.pushes.flatMap((push) => (push.type === 'live' ? [push.event] : []))
      expect(live).toMatchObject([
        { kind: 'message_delta', messageId: 'm1', offset: 0, text: '先看' },
        { kind: 'message_delta', messageId: 'm1', offset: 2, text: '一下目录' },
        { kind: 'message_delta', messageId: 'm2', offset: 0, text: '看完了' },
      ])
    }, patient)
    expect((await s.api.session(id)).title).toBe('目录里有什么')
  },
)

scene(
  '审批：允许、拒绝各一次',
  {
    scenario: {
      turns: [
        [tool('t1'), ask('t1'), say('m1', '删掉了')],
        [tool('t2'), ask('t2')],
      ],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    const rounds = [
      { kind: 'allow_once', reason: 'completed' },
      { kind: 'reject_once', reason: 'cancelled' },
    ]
    const chosen: string[] = []
    for (const [i, { kind, reason }] of rounds.entries()) {
      const prompted = await s.api.prompt(id, `清理第 ${i + 1} 个目录`)
      const { approvalId, options, state } = await approval(s, id, i + 1)
      expect(state).toEqual({ status: 'pending' })
      expect((await s.api.session(id)).currentTurn?.status).toBe('awaiting_approval')
      const { optionId } = options.find((option) => option.kind === kind)!
      chosen.push(optionId)
      const { commandId } = await s.api.answer(id, approvalId, optionId)
      expect(await s.api.settled(commandId)).toMatchObject({ status: 'done' })
      expect((await s.api.finished(id, prompted)).reason).toBe(reason)
      expect((await approval(s, id, i + 1)).state).toEqual({ status: 'answered', optionId })
    }
    expect(new Set(chosen).size).toBe(2)
    expect(await answers(s)).toEqual(chosen.map((optionId) => ({ outcome: 'selected', optionId })))
    expect(await s.api.texts(id)).toEqual(['删掉了'])
  },
)

scene(
  '等待审批时断线又重连',
  { scenario: { turns: [[tool('t1'), ask('t1'), say('m1', '删掉了')]] } },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '清理目录')
    const { approvalId, options } = await approval(s, id)
    const { optionId } = options.find(({ kind }) => kind === 'allow_once')!
    s.link.cut()
    await s.api.until(s.machineId, 'offline')
    expect(await refusal(s.api.answer(id, approvalId, optionId))).toMatchObject({
      code: 'machine_offline',
    })

    s.link.restore()
    await s.api.until(s.machineId, 'online')
    expect((await approval(s, id)).state).toEqual({ status: 'pending' })
    await s.api.answer(id, approvalId, optionId)
    expect((await s.api.ended(id, turnId)).reason).toBe('completed')
    expect(await answers(s)).toEqual([{ outcome: 'selected', optionId }])
    expect(await s.api.texts(id)).toEqual(['删掉了'])
  },
)

scene(
  '等待审批时取消回合',
  { scenario: { turns: [[tool('t1'), ask('t1'), say('m1', '说不到这一句')]] } },
  async (s) => {
    const { id } = await s.newSession()
    const { turnId } = await s.api.prompt(id, '清理目录')
    const { approvalId } = await approval(s, id)
    const { commandId } = await s.api.cancel(id)
    expect(await s.api.settled(commandId)).toMatchObject({ status: 'done' })
    expect((await s.api.ended(id, turnId)).reason).toBe('cancelled')
    expect((await approval(s, id)).state).toEqual({ status: 'expired' })
    expect(await answers(s)).toEqual([{ outcome: 'cancelled' }])
    expect(await refusal(s.api.answer(id, approvalId, 'yes'))).toMatchObject({
      code: 'approval_not_pending',
    })
    expect(await s.api.texts(id)).toEqual([])
  },
)

scene(
  '回合进行中适配器进程退出',
  {
    warnings: ['adapter exited: adapter exited (code 1)'],
    scenario: {
      turns: [
        [
          ...[say('m1', '先说一句'), tool('t1')],
          { do: 'permission', toolId: 't1', title: '删除目录', noWait: true },
          ...[gate('go'), { do: 'exit', code: 1 } as const],
        ],
      ],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    const prompted = await s.api.prompt(id, '清理目录')
    await approval(s, id)
    await s.open('go')
    expect((await s.api.finished(id, prompted)).reason).toBe('interrupted')
    expect((await approval(s, id)).state).toEqual({ status: 'expired' })
    expect((await s.api.recorded(id, 'notice')).body.code).toBe('adapter_exited')
    // 会话还能接着用
    const next = await s.api.prompt(id, '继续')
    expect((await s.api.ended(id, next.turnId)).reason).toBe('completed')
    expect(await s.api.texts(id)).toEqual(['先说一句', 'Done.'])
  },
)

scene('回合进行中再发消息', { scenario: { turns: [[gate('go')]] } }, async (s) => {
  const { id } = await s.newSession()
  const { turnId, commandId } = await s.api.prompt(id, '第一件事')
  // 马上就发，和已经交给 agent 之后再发
  expect(await refusal(s.api.prompt(id, '第二件事'))).toMatchObject({ code: 'turn_in_progress' })
  await s.api.settled(commandId)
  expect(await refusal(s.api.prompt(id, '第二件事'))).toMatchObject({ code: 'turn_in_progress' })
  await s.open('go')
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  expect(await promptsSeen(s)).toBe(1)
  expect((await s.api.records(id)).map(({ kind }) => kind)).toEqual(['user_message', 'turn_end'])
})

scene('运行中改模型、强度、档位', { scenario: { turns: [[gate('go')]] } }, async (s) => {
  const { id } = await s.newSession()
  const { turnId, commandId } = await s.api.prompt(id, '开始干活')
  await s.api.settled(commandId)
  const changes: [OptionId, string][] = [
    ['model', 'fake-small'],
    ['effort', 'high'],
    ['mode', 'read-only'],
  ]
  for (const [option, value] of changes) {
    const { options } = await s.api.setOption(id, option, value)
    expect(options?.[option]?.current).toBe(value)
    expect(options).toMatchObject({
      model: { choices: [{ value: 'fake-large' }, { value: 'fake-small' }] },
      effort: { choices: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
      mode: { choices: [{ value: 'read-only' }, { value: 'agent' }, { value: 'full-access' }] },
    })
  }
  const values = (await s.agent.log())
    .filter(({ method }) => method === 'session/set_config_option')
    .map(({ params }) => (params as { value: string }).value)
  expect(values).toEqual(changes.map(([, value]) => value))
  await s.open('go')
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  expect((await s.api.session(id)).chosenOptions).toEqual(Object.fromEntries(changes))
})

scene('新建会话后过了空闲时间才发第一条消息', { config: { idleMinutes: 0.01 } }, async (s) => {
  const { id, projectId } = await s.newSession()
  // 和网页一样，新建之前先看有哪些可选项：适配器这时就起来了
  await s.api.options(projectId)
  // 空闲时间是 600 毫秒
  await sleep(1000)
  for (const texts of [['Done.'], ['Done.', 'Done.']]) {
    await vi.waitFor(async () => expect(await adaptersOf(s.agent)).toEqual([]), patient)
    const prompted = await s.api.prompt(id, `第 ${texts.length} 条消息`)
    expect((await s.api.finished(id, prompted)).reason).toBe('completed')
    expect(await s.api.texts(id)).toEqual(texts)
  }
})

scene('第一条消息附带了一个无效的选项', {}, async (s) => {
  const { id } = await s.newSession({ model: 'no-such-model' })
  const { turnId, commandId } = await s.api.prompt(id, '开始干活')
  expect(await s.api.settled(commandId)).toMatchObject({
    ...{ status: 'failed', error: { code: 'option_invalid', option: 'model' } },
  })
  expect((await s.api.ended(id, turnId)).reason).toBe('failed')
  expect((await s.api.recorded(id, 'notice', turnId)).body).toMatchObject({
    ...{ code: 'option_invalid', option: 'model' },
  })
  expect(await promptsSeen(s)).toBe(0)
  await vi.waitFor(async () => {
    const { options } = await s.api.session(id)
    expect(options?.model?.choices.map(({ value }) => value)).toEqual(['fake-large', 'fake-small'])
  }, patient)

  await s.api.setOption(id, 'model', 'fake-small')
  const next = await s.api.prompt(id, '再来一次')
  expect((await s.api.ended(id, next.turnId)).reason).toBe('completed')
  expect((await s.api.session(id)).options?.model?.current).toBe('fake-small')
})

scene(
  '适配器退出时留下了还在运行的子进程',
  {
    warnings: ['adapter exited: adapter exited (code 1)'],
    scenario: {
      turns: [
        [
          tool('t1'),
          { do: 'spawn_orphan', pidFile: 'command', toolId: 't1' },
          { do: 'spawn_orphan', pidFile: 'member', holdOutput: true },
          ...[gate('go'), { do: 'exit', code: 1 } as const],
        ],
        [NEVER],
      ],
    },
  },
  async (s) => {
    const { id } = await s.newSession()
    const prompted = await s.api.prompt(id, '跑一条很久的命令')
    await vi.waitFor(() => expect(existsSync(join(s.agent.dir, 'member'))).toBe(true), patient)
    const member = Number(await readFile(join(s.agent.dir, 'member'), 'utf8'))
    const left = [...(await commandPids(s.agent, 'command')), member]
    const running = async () => {
      const found = await Promise.all(left.map(alive))
      return left.filter((_, i) => found[i])
    }
    expect(await running()).toEqual(left)

    await s.open('go')
    expect((await s.api.finished(id, prompted)).reason).toBe('interrupted')
    const next = await s.api.prompt(id, '继续')
    // agent 又打开了这个会话，那时它们都已经没了
    await vi.waitFor(async () => expect(await promptsSeen(s)).toBe(2), patient)
    expect(await running()).toEqual([])
    // 带着命令的 shell 没有机会接着跑下一条
    expect(existsSync(join(s.agent.dir, 'command.next'))).toBe(false)
    await s.api.cancel(id)
    expect((await s.api.ended(id, next.turnId)).reason).toBe('cancelled')
  },
)

// ---- 表里没有的 ----

scene(
  '等待审批时边缘被杀',
  { scenario: { turns: [[tool('t1'), ask('t1'), say('m1', '说不到这一句')]] } },
  async (s) => {
    const { id } = await s.newSession()
    const prompted = await s.api.prompt(id, '清理目录')
    await approval(s, id)
    await s.killEdge()
    await s.api.until(s.machineId, 'offline')

    await s.startEdge()
    expect((await s.api.finished(id, prompted)).reason).toBe('interrupted')
    expect((await approval(s, id)).state).toEqual({ status: 'expired' })
    const next = await s.api.prompt(id, '继续')
    expect((await s.api.finished(id, next)).reason).toBe('completed')
    expect(await s.api.texts(id)).toEqual(['Done.'])
  },
)
