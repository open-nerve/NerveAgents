// 抽签只在开始前做，连上哪一边快、哪个进程跑得快都不改变这轮要做的事。
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { expect, vi } from 'vitest'
import type {
  ChosenOptions,
  CommandState,
  DurableRecord,
  OptionId,
  Session,
  SessionOptions,
} from '@nerveagents/protocol'
import { systemClock } from '../../edge/src/clock.js'
import { adaptersOf } from '../../edge/test/driver/helpers.js'
import { gate, NEVER, say, stateDir } from '../../edge/test/edge-helpers.js'
import type { LogEntry, Step } from '../../edge/test/fake-agent/scenario.js'
import { patient, refusal } from './api.js'
import { checkTools, snapshot } from './tool-check.js'
import { historyOf } from './check.js'
import { work, type Stack } from './stack.js'

/** Mulberry32。种子差 1 的两轮，开头几次选择也要尽量不同 */
function choices(seed: number) {
  function next() {
    seed = (seed + 0x6d2b79f5) | 0
    let n = Math.imul(seed ^ (seed >>> 15), seed | 1)
    n ^= n + Math.imul(n ^ (n >>> 7), n | 61)
    return ((n ^ (n >>> 14)) >>> 0) / 2 ** 32
  }
  const index = (size: number) => Math.floor(next() * size)
  const pick = <const T>(...items: T[]): T => items[index(items.length)]!
  const shuffle = <T>(items: T[]): T[] => {
    const left = [...items]
    return items.map(() => left.splice(index(left.length), 1)[0]!)
  }
  return { pick, shuffle }
}

type Ending = 'complete' | 'fail' | 'exit' | 'cancel' | 'yes' | 'no' | 'kill' | 'stop' | 'delete'
type Part = {
  total: number
  parallel?: 'command' | 'integration'
  n: number
  text: string
  ending: Ending
  duplicate?: boolean
  approval: boolean
  prefix: string[]
  option?: OptionId
  optionFault?: 'before-command' | 'after-command' | 'before-result' | 'repeat'
  followUp?: Part
}

const settings = {
  model: {
    configId: 'fake-model',
    label: 'Model',
    current: 'fake-large',
    list: ['fake-large', 'fake-small'],
  },
  effort: {
    configId: 'fake-effort',
    label: 'Effort',
    current: 'medium',
    list: ['low', 'medium', 'high'],
  },
  mode: {
    configId: 'fake-permissions',
    label: 'Permissions',
    current: 'agent',
    list: ['read-only', 'agent', 'full-access'],
  },
} as const

function permission(n: number): Step[] {
  const toolId = `ask-${n}`
  return [
    { do: 'tool', id: toolId, kind: 'execute', titles: ['检查文件'] },
    { do: 'permission', toolId, title: `检查请求（${n}）` },
  ]
}

/** 忙着的会话里，有的等审批，有的等工具返回，还有的会在断线时说完。 */
export function draw(seed: number) {
  const { pick, shuffle } = choices(seed)
  const tools = choices(seed ^ 0x12345678)
  const fault = pick(
    'before-result',
    'before-command',
    'expire',
    'after-command',
    'cut',
    'before-ack',
    'after-records',
    'freeze',
  )
  const restartCenter = fault !== 'freeze' && pick(false, true)
  const restart = pick('kill', 'stop')
  const byPrompt: Record<string, Step[]> = {}
  let count = 0
  function part(ending: Ending, again = false): Part {
    const n = ++count
    const text = `本轮问题（${n}）`
    const steps: Step[] = [{ do: 'title', title: `自动标题（${n}）` }]
    byPrompt[text] = steps
    const prefix: string[] = []
    function talk(i: number) {
      const id = `m-${n}-${i}`
      steps.push(say(id, `答复（${n}）`, `第${i}段`), work(`t-${n}-${i}`))
      return id
    }
    const k = again ? pick(1, 2) : pick(2, 3, 4)
    for (let i = 0; i < k; i++) prefix.push(talk(i))
    const approval =
      ending === 'yes' || ending === 'no' || (ending === 'cancel' && pick(true, false))
    if (approval) {
      steps.push(...permission(n))
      talk(k)
    } else if (!again) {
      steps.push(gate(`go-${n}`))
      talk(k)
      if (ending === 'kill') steps.push(NEVER)
      else {
        steps.push(gate(`tail-${n}`))
        talk(k + 1)
      }
    }
    if (ending === 'fail') steps.push({ do: 'fail', message: `失败（${n}）` })
    if (ending === 'exit') steps.push({ do: 'exit', code: 1 })
    const parallel =
      !again && ['complete', 'fail', 'exit'].includes(ending)
        ? tools.pick('command', 'integration')
        : undefined
    if (parallel) {
      // 先开两个同名工具，下一条结论以后再报告这次失败。
      const id = 'parallel-' + n
      const command = parallel === 'command'
      steps.splice(3, 0, {
        do: 'tool',
        kind: 'execute',
        id,
        titles: ['查看文件'],
        wire: {
          rawInput: command ? { command: 'fixture-check' } : { server: 'fixture', tool: 'check' },
        },
      })
      const tail = steps.findIndex((step) => step.do === 'gate' && step.file === 'tail-' + n)
      steps.splice(tail, 0, {
        do: 'tool',
        kind: 'execute',
        id,
        titles: [],
        wire: {
          status: 'failed',
          rawOutput: command ? { exit_code: 7 } : { error: { message: 'fixture-failure' } },
        },
      })
    }
    const total =
      prefix.length + (again ? 0 : parallel ? 2 : ending === 'yes' || ending === 'kill' ? 1 : 0)
    return { n, text, ending, approval, prefix, total, ...(parallel && { parallel }) }
  }

  const sources = Array.from({ length: pick(1, 2) }, () => part(pick('complete', 'fail', 'exit')))
  const actor = part(pick('cancel', 'yes', 'no'))
  const held = Array.from({ length: pick(1, 1, 2) }, () => part(restart))
  const remove = pick(true, false) ? part('delete') : undefined
  const parts = shuffle([...sources, actor, ...held, ...(remove ? [remove] : [])])
  for (const p of parts) {
    if (p === parts[0] || pick(true, false)) p.option = pick('model', 'effort', 'mode')
    if (p.ending !== 'delete' && (held.includes(p) || pick(true, false)))
      p.followUp = part('complete', true)
  }
  pick(...parts).duplicate = true
  const plan = {
    scenario: { byPrompt },
    fault,
    parts,
    sources,
    actor,
    held,
    restartCenter,
    restart,
    rename: pick(...parts),
    quiet: pick(2000, 3000),
    renameEarly: pick(true, false),
    extra: pick(true, false),
  }
  const faultOnOption = pick(
    null,
    'before-result',
    null,
    'before-command',
    'repeat',
    'after-command',
    null,
    null,
  )
  if (restart === 'stop' && pick(true, false)) {
    const t = pick(...held)
    t.approval = true
    const steps = byPrompt[t.text]!
    const pause = steps.findIndex((step) => step.do === 'gate')
    steps.splice(pause, 0, ...permission(t.n))
  }
  if (faultOnOption) pick(...parts.filter((t) => t.option)).optionFault = faultOnOption
  return plan
}

type Plan = ReturnType<typeof draw>
type Turn = Part & {
  id: string
  turnId: string
  native: string
  pid: number
  chosen: Required<ChosenOptions>
  approvalId?: string
  renamed?: string
}
type Order = {
  id: string
  kind: CommandState['kind']
  params: { sessionId: string } & Record<string, unknown>
  expired?: boolean
  result?: object
}

type Saved = {
  title: string
  values: Record<string, string>
  history: { messageId: string; toolCallId?: string }[]
}

/** 错误里只说哪处对不上，不显示两边的原文。 */
function same(actual: unknown, expected: unknown, what: string) {
  expect(isDeepStrictEqual(actual, expected), what).toBe(true)
}

async function saved(s: Stack, t: Turn): Promise<Saved> {
  return JSON.parse(
    await readFile(join(s.agent.dir, 'state/sessions', `${t.native}.json`), 'utf8'),
  ) as Saved
}

function toOptions({ values }: Saved) {
  const options = {} as SessionOptions
  for (const key of Object.keys(settings) as OptionId[]) {
    const { configId, label, current, list } = settings[key]
    options[key] = {
      current: values[configId] ?? current,
      choices: list.map((value) => ({ value, label: value, description: `${label}: ${value}` })),
    }
  }
  return options
}

/** 每次用户能看到新选项时就查，包括下一条消息刚交给 agent 时。 */
async function checkView(s: Stack, t: Turn, view?: Session) {
  const actual = await saved(s, t)
  const options = toOptions(actual)
  const chosen = Object.fromEntries(Object.entries(options).map(([k, v]) => [k, v!.current]))
  same(chosen, t.chosen, 'the agent lost a chosen option')
  const check = (page: Session) => {
    same(page.options, options, 'options differ from the agent')
    same(page.chosenOptions, chosen, 'chosen options differ from the agent')
    same(page.title, t.renamed ?? actual.title, 'unexpected title')
  }
  if (view) check(view)
  await vi.waitFor(async () => check(await s.api.session(t.id)), patient)
  return options
}

function prompts(log: LogEntry[], kind: 'request' | 'reply') {
  return log
    .filter((e) => e.kind === kind && e.method === 'session/prompt')
    .map((e) => {
      const { sessionId, prompt } = e.params as { sessionId: string; prompt: { text: string }[] }
      return { ...e, native: sessionId, text: prompt[0]!.text }
    })
}

async function repeated(s: Stack, commandId: string) {
  const { link } = s
  const replies = await vi.waitFor(() => {
    const all = link.passed('edge', 'command_result').filter((r) => r.commandId === commandId)
    expect(all.length, 'results for a repeated command').toBeGreaterThanOrEqual(2)
    return all
  }, patient)
  expect(replies.length).toBe(2)
  expect(replies[0]!.ok).toBe(true)
  same(replies[0], replies[1], 'a repeated command has a different result')
}

function breakOnCommand(
  s: Stack,
  when: 'before-command' | 'after-command' | 'before-result' | 'expire',
) {
  if (when === 'before-result') return s.link.cutBefore('edge', 'command_result')
  if (when === 'after-command') return s.link.cutAfter('center', 'command')
  return s.link.cutBefore('center', 'command')
}

/** 记住用户请求和实际交到 agent 手里的会话，每条消息在这一轮只用一次。 */
async function start(
  s: Stack,
  part: Part,
  steps: string[],
  orders: Order[],
  previous?: Turn,
): Promise<Turn> {
  const { api, link } = s
  const { text, n } = part
  const { id } = previous ?? (await s.newSession())
  const options = previous?.chosen ?? {}
  steps.push(
    `prompt ${n} ${part.ending} ${part.prefix.length} ${part.approval ? 'approval' : 'tool'}`,
  )
  if (part.duplicate) {
    steps.push(`repeat prompt ${n} before its result`)
    link.repeatNext('center', 'command', 'command_result')
  }
  const { commandId, turnId } = await api.prompt(id, text)
  expect((await api.settled(commandId)).status).toBe('done')
  if (part.duplicate) await repeated(s, commandId)
  const records = await vi.waitFor(async () => {
    const records = (await api.records(id)).filter((r) => r.turnId === turnId)
    expect(records.filter((r) => r.kind === 'agent_message').length).toBeGreaterThanOrEqual(
      part.prefix.length,
    )
    if (part.approval) expect(records.some((r) => r.kind === 'approval')).toBe(true)
    return records
  }, patient)
  expect(records.flatMap((r) => (r.kind === 'agent_message' ? [r.messageId] : []))).toEqual(
    part.prefix,
  )
  const first = records[0]!
  same(first.kind === 'user_message' && first.body.text, text, 'unexpected prompt')
  const asked = prompts(await s.agent.log(), 'request').filter((e) => e.text === text)
  expect(asked.length, 'prompt count at the agent').toBe(1)
  const { native, pid, offered } = asked[0]!
  const chosen = {
    model: settings.model.current,
    effort: settings.effort.current,
    mode: settings.mode.current,
    ...options,
  }
  for (const key of Object.keys(settings) as OptionId[]) {
    const value = offered!.find((o) => o.id === settings[key].configId)?.currentValue
    same(value, chosen[key], `wrong ${key} when the agent received the prompt`)
  }
  const params = { sessionId: id, turnId, text, options, nativeSessionId: previous?.native ?? null }
  orders.push({ id: commandId, kind: 'prompt', params, result: { nativeSessionId: native } })
  if (previous) expect(native).toBe(previous.native)
  const t: Turn = { ...part, id, turnId, native, pid, chosen }
  if (previous?.renamed) t.renamed = previous.renamed
  if (part.approval) {
    const entry = records.find((r) => r.kind === 'approval')!
    expect(entry.body.state.status).toBe('pending')
    expect(entry.body.options.find((o) => o.optionId === 'yes')?.kind).toBe('allow_once')
    expect(entry.body.options.find((o) => o.optionId === 'no')?.kind).toBe('reject_once')
    t.approvalId = entry.body.approvalId
  }
  await checkView(s, t)
  if (part.option) {
    const option = part.option
    const { current, list } = settings[option]
    const value = list.find((v) => v !== current)!
    t.chosen[option] = value
    const fault = part.optionFault
    steps.push(`set_option ${n} ${option} ${fault ?? 'online'}`)
    const from = link.passed('center', 'command').length
    const cut = fault && fault !== 'repeat' ? breakOnCommand(s, fault) : undefined
    if (fault === 'repeat') link.repeatNext('center', 'command', 'command_result')
    // 这个 HTTP 要等边缘给出结果才会返回，先等规则命中再恢复。
    const pending = api.setOption(id, option, value)
    if (cut) {
      pending.catch(() => {}) // 规则没命中时没有人等
      await cut
      await api.until(s.machineId, 'offline')
      steps.push('restore')
      link.restore()
    }
    const session = await pending
    const sent = link.passed('center', 'command').slice(from)
    expect(sent.length).toBe(1)
    const commandId = sent[0]!.commandId
    if (fault === 'repeat') await repeated(s, commandId)
    expect((await api.settled(commandId)).status).toBe('done')
    const options = await checkView(s, t, session)
    expect(options[option]!.current).toBe(value)
    orders.push({
      id: commandId,
      kind: 'set_option',
      params: { sessionId: id, option, value, nativeSessionId: native },
      result: { options },
    })
  }
  return t
}

async function spool(s: Stack, id: string): Promise<DurableRecord[]> {
  const body = await readFile(stateDir(s.config, 'spool', `${id}.jsonl`), 'utf8')
  return body
    .split('\n')
    .slice(1, -1)
    .map((line) => JSON.parse(line) as DurableRecord)
}

/** 上一条确认不该撞到新规则上，或者混进下一次的重放里。 */
async function confirmed(s: Stack, turns: Turn[]) {
  await vi.waitFor(async () => {
    const left = await Promise.all(turns.map((t) => spool(s, t.id)))
    expect(left.flat().length, 'unconfirmed records').toBe(0)
  }, patient)
}

/** 对方真正收到的指令和用户点的按钮都要记下来。断线前没发出去的，有的重发，有的过期。 */
async function act(s: Stack, t: Turn, orders: Order[], steps: string[], expired = false) {
  const { id: sessionId, turnId, approvalId, ending: optionId } = t
  const cancel = optionId === 'cancel'
  const kind = cancel ? 'cancel' : 'answer_approval'
  const params = cancel ? { sessionId, turnId } : { sessionId, approvalId, optionId }
  steps.push(`${kind} ${t.n} ${optionId}`)
  const { commandId: id } = cancel
    ? await s.api.cancel(sessionId)
    : await s.api.answer(sessionId, approvalId!, optionId)
  orders.push({ id, kind, params, expired })
  return id
}

/** 直到每个还在干活的 agent 都说完，断线期间的记录要确实在磁盘上。 */
async function network(plan: Plan, s: Stack, turns: Turn[], orders: Order[], steps: string[]) {
  const { link, api, machineId } = s
  const { fault, restartCenter } = plan
  const actor = turns.find((t) => t.n === plan.actor.n)!
  const sources = turns.filter((t) => plan.sources.some((p) => p.n === t.n))
  const [lead] = sources
  const title = turns.find((t) => t.n === plan.rename.n)!
  async function rename() {
    steps.push(`rename ${title.n}`)
    title.renamed = `用户标题（${title.n}）`
    same((await api.rename(title.id, title.renamed)).title, title.renamed, 'rename failed')
  }
  if (plan.renameEarly) await rename()
  if (plan.extra) {
    steps.push(`prompt again while busy ${actor.n}`)
    expect((await refusal(api.prompt(actor.id, '进行中重复提交'))).code).toBe('turn_in_progress')
  }
  await confirmed(s, turns)
  steps.push(fault)
  let sent: string | undefined
  let triggered = false
  switch (fault) {
    case 'cut':
      link.cut()
      break
    case 'freeze':
      link.freeze()
      sent = await act(s, actor, orders, steps)
      break
    case 'before-ack':
    case 'after-records': {
      const cut =
        fault === 'before-ack'
          ? link.cutBefore('center', 'records_ack')
          : link.cutAfter('edge', 'records')
      await s.open(`go-${lead!.n}`)
      triggered = true
      await cut
      break
    }
    default: {
      const cut = breakOnCommand(s, fault)
      sent = await act(s, actor, orders, steps, fault === 'expire')
      await cut
    }
  }

  if (fault !== 'freeze') {
    await api.until(machineId, 'offline')
    const target = turns.find((t) => t.n === plan.held[0]!.n)!
    steps.push(`cancel offline ${target.n}`)
    expect((await refusal(api.cancel(target.id))).code).toBe('machine_offline')
    if (fault === 'expire') {
      // 期限只由中心判断。改成刚过去，省掉每次都等满 30 秒。
      await vi.waitFor(() => expect(api.statuses(sent!).at(-1)?.status).toBe('unknown'), patient)
      const expired = await s.sql(
        "UPDATE command SET deadline_at=now()-interval '1 second' WHERE status='unknown' RETURNING to_json(id)",
      )
      expect(expired).toEqual([sent])
    }
  }
  if (!plan.renameEarly) await rename()
  if (restartCenter) {
    steps.push('stop center')
    await s.stopServer()
  }
  const waiting = await Promise.all(
    sources.map(async (t) => {
      steps.push(`release ${t.n}`)
      if (t !== lead || !triggered) await s.open(`go-${t.n}`)
      await s.open(`tail-${t.n}`)
      const pending = await vi.waitFor(async () => {
        const all = await spool(s, t.id)
        expect(all.at(-1)?.kind).toBe('turn_end')
        return all
      }, patient)
      return { id: t.id, pending }
    }),
  )

  if (restartCenter) {
    steps.push('start center')
    await s.startServer()
  }
  if (fault === 'freeze') {
    steps.push(`silent ${plan.quiet} ms`)
    await new Promise<void>((done) => systemClock.after(plan.quiet, done))
  }
  const from = link.uploads.length
  steps.push('restore')
  link.restore()
  await api.until(machineId, 'online')
  if (fault !== 'freeze') {
    await vi.waitFor(
      () => expect(link.uploads.slice(from).some((m) => m.type === 'commands_state')).toBe(true),
      patient,
    )
    // 即使对账为空，也必须排在所有积压记录之后。不能只看最终数据库。
    const uploads = link.uploads.slice(from)
    const firstResult = uploads.findIndex(
      (m) => m.type === 'command_result' || m.type === 'commands_state',
    )
    for (const { id, pending } of waiting) {
      const resent = uploads
        .slice(0, firstResult)
        .flatMap((m) => (m.type === 'records' && m.sessionId === id ? m.records : []))
      same(resent, pending, 'backlog not sent before results')
    }
    const states = uploads.filter((m) => m.type === 'commands_state')
    if (fault === 'before-result')
      expect(states.flatMap((m) => m.seen).some((r) => r.commandId === sent && r.ok)).toBe(true)
    if (fault === 'before-command' || fault === 'expire')
      expect(states.flatMap((m) => m.unseen)).toContain(sent)
  }
  if (fault === 'expire') {
    const final = await api.settled(sent!)
    expect(final.status).toBe('undelivered')
    expect(final.error?.code).toBe('command_undelivered')
    expect((await api.session(actor.id)).currentTurn?.id).toBe(actor.turnId)
    const reached = (await s.agent.log()).some(
      (e) =>
        e.pid === actor.pid &&
        (e.method === 'session/cancel' ||
          (e.kind === 'response' && e.method === 'session/request_permission')),
    )
    expect(reached, 'an undelivered command reached the agent').toBe(false)
    sent = undefined
  }
  sent ??= await act(s, actor, orders, steps)
  expect((await api.settled(sent)).status).toBe('done')
  await Promise.all([...sources, actor].map((t) => api.ended(t.id, t.turnId)))
}

/** 跟踪标记已核实前缀。只有强停时边缘还没见过的末句需要补发。 */
async function interrupt(plan: Plan, s: Stack, held: Turn[], steps: string[]) {
  const { api, link } = s
  // 回合结尾已送到，也可能还没清掉标记。这里只打断仍在等的回合。
  const marks = held.map((t) => `${t.id}.json`).sort()
  await vi.waitFor(async () => {
    expect((await readdir(stateDir(s.config, 'turns'))).sort()).toEqual(marks)
  }, patient)
  steps.push(`${plan.restart} edge ${held.map((t) => t.n).join(' ')}`)
  const kill = plan.restart === 'kill'
  if (kill) {
    s.edge.child.kill('SIGSTOP')
    try {
      // 边缘不知道的最后一句，只有重放才看得到。
      for (const t of held) await s.open(`go-${t.n}`)
      await vi.waitFor(async () => {
        for (const t of held) {
          const last = `m-${t.n}-${t.prefix.length}`
          const { history } = await saved(s, t)
          expect(history.some((m) => m.messageId === last)).toBe(true)
          expect(history.some((m) => m.toolCallId === 't-' + t.n + '-' + t.prefix.length)).toBe(
            true,
          )
        }
      }, patient)
    } finally {
      await s.killEdge()
    }
  } else await s.stopEdge()
  await api.until(s.machineId, 'offline')
  steps.push('start edge')
  const from = link.uploads.length
  await s.startEdge()
  await api.until(s.machineId, 'online')
  for (const t of held) {
    expect((await api.ended(t.id, t.turnId)).reason).toBe('interrupted')
    const replayed = link.uploads
      .slice(from)
      .flatMap((m) => (m.type === 'records' && m.sessionId === t.id ? m.records : []))
    const ids = replayed.flatMap((r) => (r.kind === 'agent_message' ? [r.nativeId] : []))
    expect(ids).toEqual(kill ? [`m-${t.n}-${t.prefix.length}`] : [])
  }
}

/** 先留一份删除前的对照；删除后这份会话的指令也跟着没了。 */
async function audit(s: Stack, orders: Order[]) {
  // prompt 收尾会删掉重复的 text，要从那个回合的 user_message 里取回来。
  const all = await s.sql<
    Order & { status: string; sessionId: string | null; code: string | null }
  >(`
    SELECT json_build_object('id',id,'kind',kind,'status',status,'result',result,
       'code',error->>'code','sessionId',session_id,'params',
       CASE WHEN kind = 'prompt' THEN params || (
         SELECT body FROM record WHERE turn_id = command.params->>'turnId'
             AND session_id = command.session_id AND kind = 'user_message'
       ) ELSE params END) FROM command`)
  const dirs = all.filter((r) => r.kind === 'check_dir')
  expect(dirs.length).toBe(1)
  const [dir] = dirs
  expect(dir!.status).toBe('done')
  same(dir!.params, { path: s.agent.dir }, 'wrong project directory')
  same(dir!.result, { resolvedPath: s.agent.dir }, 'wrong checked directory')
  const rows = all.filter((r) => r.kind !== 'check_dir')
  expect(rows.map((r) => r.id).sort()).toEqual(orders.map((r) => r.id).sort())
  for (const order of orders) {
    const { id, kind, params, expired, result } = order
    const row = rows.find((r) => r.id === id)!
    expect(row.kind).toBe(kind)
    expect(row.sessionId).toBe(kind === 'close_session' ? null : params.sessionId)
    for (const [key, value] of Object.entries(params))
      same(row.params[key], value, `unexpected ${kind} parameter ${key}`)
    expect(row.status).toBe(expired ? 'undelivered' : 'done')
    expect(row.code).toBe(expired ? 'command_undelivered' : null)
    same(row.result, result ?? null, `unexpected ${kind} result`)
    const deliveries = s.link.passed('center', 'command').filter((m) => m.commandId === id)
    expect(deliveries.length).toBe(expired ? 0 : 1)
    if (!expired) {
      expect(deliveries[0]!.kind).toBe(kind)
      same(deliveries[0]!.params, row.params, `unexpected ${kind} on the wire`)
    }
  }
}

async function remove(s: Stack, t: Turn, orders: Order[], steps: string[]) {
  steps.push(`check before delete ${t.n}`)
  await audit(s, orders)
  await checkView(s, t)
  // 删除会级联清理中心记录，不能等到 checkAll 才看。这个会话只发过一条消息。
  const records = await s.api.records(t.id)
  const before = records.filter((r) => r.kind === 'agent_message')
  expect(before.map((r) => r.messageId)).toEqual(t.prefix)
  const said = [
    { who: 'user', text: t.text },
    ...before.map((r) => ({ who: 'agent', messageId: r.messageId, text: r.body.text })),
  ]
  same(await historyOf(s, t.native), said, 'messages differ before deletion')
  steps.push(`delete ${t.n}`)
  await s.api.removeSession(t.id)
  await s.api.pushed('session_removed', (p) => p.sessionId === t.id)
  const close = await vi.waitFor(() => {
    const found = s.link
      .passed('center', 'command')
      .find((m) => m.kind === 'close_session' && m.params.sessionId === t.id)
    if (!found) throw new Error('close not received')
    return found
  }, patient)
  expect((await s.api.settled(close.commandId)).status).toBe('done')
  expect((await refusal(s.api.session(t.id))).code).toBe('session_not_found')
  expect(await adaptersOf(s.agent)).not.toContain(t.pid)
  same(await historyOf(s, t.native), said, 'deletion changed the native history')
  orders.push({ id: close.commandId, kind: 'close_session', params: { sessionId: t.id } })
}

/** 删掉的会话也要算在内，不能只查还看得见的。 */
async function checkAgent(s: Stack, turns: Turn[]) {
  const log = await s.agent.log()
  const asked = prompts(log, 'request')
  const replies = prompts(log, 'reply')
  const changes = log.filter((e) => e.method === 'session/set_config_option').map((e) => e.params)
  const wanted = turns.flatMap(({ native, option, chosen }) =>
    option
      ? [{ sessionId: native, configId: settings[option].configId, value: chosen[option] }]
      : [],
  )
  same(changes, wanted, 'wrong or unexpected option changes at the agent')
  same(
    asked.map((p) => p.text).sort(),
    turns.map((t) => t.text).sort(),
    'missing or unexpected prompts',
  )
  const cancels = log
    .filter((e) => e.method === 'session/cancel')
    .map((e) => (e.params as { sessionId: string }).sessionId)
  const answers = log.filter(
    (e) => e.method === 'session/request_permission' && e.kind === 'response',
  )
  expect(cancels.sort()).toEqual(
    turns
      .filter((t) => t.ending === 'cancel')
      .map((t) => t.native)
      .sort(),
  )
  expect(answers.length).toBe(turns.filter((t) => t.approval).length)
  for (const t of turns) {
    const { id, turnId, ending } = t
    const answer = replies.filter((e) => e.text === t.text && e.native === t.native)
    const interrupted =
      ending === 'exit' || ending === 'kill' || ending === 'stop' || ending === 'delete'
    // 正常停机要退回待审批的请求；这时 agent 的取消应答可能赶在管道关闭前写出。
    if (ending === 'stop' && t.approval) expect(answer.length).toBeLessThanOrEqual(1)
    else
      expect(answer.length, 'unexpected number of replies from the agent').toBe(interrupted ? 0 : 1)
    if (ending === 'delete') continue
    const records = (await s.api.records(id)).filter((r) => r.turnId === turnId)
    const end = records.at(-1)
    if (end?.kind !== 'turn_end') throw new Error('turn did not end')
    const reply = answer[0]
    const reason = interrupted
      ? 'interrupted'
      : ending === 'fail'
        ? 'failed'
        : ending === 'no' || ending === 'cancel'
          ? 'cancelled'
          : 'completed'
    expect(end.body.reason).toBe(reason)
    if (reply) {
      if (reason === 'failed') {
        const error = reply.error as { message: string }
        same(end.body.message, error.message, 'unexpected agent error')
      } else {
        const result = reply.result as { stopReason: string; usage: object }
        expect(result.stopReason).toBe(reason === 'completed' ? 'end_turn' : 'cancelled')
        if (!interrupted) same(end.body.usage, result.usage, 'unexpected token count')
      }
    }
    const notices = records.flatMap((r) => (r.kind === 'notice' ? [r.body.code] : []))
    expect(notices).toEqual(ending === 'exit' ? ['adapter_exited'] : [])
    const approvals = records.filter((r) => r.kind === 'approval')
    expect(approvals.length).toBe(t.approval ? 1 : 0)
    if (t.approval) {
      const { approvalId, state } = approvals[0]!.body
      expect(approvalId).toBe(t.approvalId)
      const cancel = ending === 'cancel' || ending === 'stop'
      expect(state).toEqual(
        cancel ? { status: 'expired' } : { status: 'answered', optionId: ending },
      )
      const got = answers.filter((e) => {
        const p = e.params as { sessionId: string; toolCall: { toolCallId: string } }
        return p.sessionId === t.native && p.toolCall.toolCallId === `ask-${t.n}`
      })
      expect(got.map((e) => e.result)).toEqual([
        { outcome: cancel ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: ending } },
      ])
    }
  }
}

export async function play(plan: Plan, s: Stack, steps: string[]) {
  const turns: Turn[] = []
  const orders: Order[] = []
  if (plan.sources.some((p) => p.ending === 'exit'))
    s.warnings.push('adapter exited: adapter exited (code 1)')
  for (const p of plan.parts) turns.push(await start(s, p, steps, orders))
  steps.push('check initial tool positions and pending links')
  const before = await snapshot(s, turns)
  await network(plan, s, turns, orders, steps)
  const removed = turns.find((t) => t.ending === 'delete')
  if (removed) await remove(s, removed, orders, steps)
  await confirmed(
    s,
    turns.filter((t) => t !== removed),
  )
  const held = turns.filter((t) => t.ending === plan.restart)
  await interrupt(plan, s, held, steps)
  for (const t of [...turns]) {
    if (t === removed) continue
    await checkView(s, t)
    if (t.followUp) {
      const next = await start(s, t.followUp, steps, orders, t)
      await s.api.ended(t.id, next.turnId)
      await checkView(s, next)
      turns.push(next)
    }
  }
  steps.push('check commands and agent')
  await audit(
    s,
    orders.filter((o) => o.kind === 'close_session' || o.params.sessionId !== removed?.id),
  )
  await checkAgent(s, turns)
  steps.push('check tool identities, positions, counts and receipts')
  await confirmed(
    s,
    turns.filter((t) => t.ending !== 'delete'),
  )
  await checkTools(s, turns, before)
}
