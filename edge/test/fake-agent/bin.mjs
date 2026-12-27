// 假的编码 agent：经标准输入输出讲 ACP v1，按剧本应答。剧本的类型见 scenario.ts
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { Readable } from 'node:stream'
import { TransformStream, WritableStream } from 'node:stream/web'
import { clearTimeout, setTimeout } from 'node:timers'
import { setTimeout as sleep } from 'node:timers/promises'
import { agent, methods, ndJsonStream, RequestError } from '@agentclientprotocol/sdk'

// 客户端只听不问时，隔这么久推送登录状态
const AUTH_PUSH_FALLBACK_MS = 1000
const GATE_POLL_MS = 10
const EMAIL = 'fake-user@example.com'
const USAGE = { totalTokens: 30, inputTokens: 20, outputTokens: 10 }
const PERMISSION_OPTIONS = [
  { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'yes-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
]

function choice(id, name, category, currentValue, values) {
  const options = values.map((value) => ({ value, name: value, description: `${name}: ${value}` }))
  return { id, name, category, currentValue, options }
}

const DEFAULT_OPTIONS = [
  choice('fake-model', 'Model', 'model', 'fake-large', ['fake-large', 'fake-small']),
  choice('fake-effort', 'Effort', 'thought_level', 'medium', ['low', 'medium', 'high']),
  choice('fake-permissions', 'Permissions', 'mode', 'agent', ['read-only', 'agent', 'full-access']),
]

// ---- 剧本 ----

function die(message) {
  writeSync(2, `fake-agent: ${message}\n`)
  process.exit(2)
}

const isString = (v) => typeof v === 'string'
const isInteger = (v) => Number.isInteger(v)
const isStrings = (v) => Array.isArray(v) && v.every(isString)
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const optional = (check) => Object.assign((v) => v === undefined || check(v), { optional: true })
const listOf = (check) => (v) => Array.isArray(v) && v.every(check)
const isDiff = (v) =>
  isObject(v) &&
  isString(v.path) &&
  isString(v.newText) &&
  (v.oldText === null || isString(v.oldText))
const isOption = (v) =>
  isObject(v) &&
  [v.id, v.name, v.category, v.currentValue].every(isString) &&
  listOf((c) => isObject(c) && isString(c.value) && isString(c.name))(v.options)
const isLink = (v) =>
  isObject(v) && isString(v.drop) && isString(v.when?.option) && isString(v.when?.value)

const STEP_FIELDS = {
  message: { id: isString, parts: isStrings },
  tool: {
    id: isString,
    kind: isString,
    titles: isStrings,
    status: optional((v) => v === 'completed' || v === 'failed'),
    command: optional((v) => isObject(v) && isString(v.command) && isString(v.cwd)),
    diffs: optional(listOf(isDiff)),
  },
  permission: { toolId: isString, title: isString, withCommand: optional((v) => v === !!v) },
  gate: { file: isString },
  wait: {},
  ignore_cancel: {},
  hang: {},
  exit: { code: isInteger },
  spawn_orphan: { pidFile: isString },
  title: { title: isString },
  usage: { used: isInteger, size: isInteger },
  fail: { message: isString },
}

const SCENARIO_FIELDS = {
  cliVersion: optional(isString),
  auth: optional(
    (v) => isObject(v) && (v.state === 'authenticated' || v.state === 'unauthenticated'),
  ),
  options: optional(listOf(isOption)),
  linkedReset: optional(isLink),
  turns: optional(listOf(Array.isArray)),
  startup: optional((v) => v === 'hang' || v === 'exit'),
}

function checkFields(value, fields, what) {
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(fields, key)) die(`${what} does not take "${key}"`)
  }
  for (const [key, check] of Object.entries(fields)) {
    if (value[key] === undefined && !check.optional) die(`${what} needs "${key}"`)
    if (!check(value[key])) die(`${what} has a bad "${key}"`)
  }
}

function checkStep(step) {
  if (!isObject(step) || !Object.hasOwn(STEP_FIELDS, step.do)) {
    die(`unknown step ${JSON.stringify(step?.do)}`)
  }
  const { do: name, ...fields } = step
  checkFields(fields, STEP_FIELDS[name], name)
}

function loadScenario(path) {
  let scenario
  try {
    scenario = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    die(`cannot read the scenario: ${error.message}`)
  }
  if (!isObject(scenario)) die('the scenario is not an object')
  checkFields(scenario, SCENARIO_FIELDS, 'scenario')
  for (const turn of scenario.turns ?? []) turn.forEach(checkStep)
  return scenario
}

const { FAKE_AGENT_SCENARIO: scenarioPath, FAKE_AGENT_STATE: stateDir } = process.env
if (!scenarioPath || !stateDir) die('FAKE_AGENT_SCENARIO and FAKE_AGENT_STATE must be set')
const scenario = loadScenario(scenarioPath)
if (scenario.startup === 'exit') process.exit(1)

const baseDir = dirname(resolve(scenarioPath))
const sessionsDir = join(stateDir, 'sessions')
mkdirSync(sessionsDir, { recursive: true })

// ---- 会话：收到第一条消息才落盘，进程重启后还在 ----

const sessions = new Map()
const sessionFile = (id) => join(sessionsDir, `${id}.json`)

function createSession(cwd) {
  const session = { id: randomUUID(), cwd, turns: 0, values: {}, history: [] }
  sessions.set(session.id, session)
  return session
}

function save(session) {
  if (session.turns === 0) return
  const temporary = `${sessionFile(session.id)}.tmp`
  writeFileSync(temporary, JSON.stringify(session))
  renameSync(temporary, sessionFile(session.id))
}

function findSession(id) {
  const session = sessions.get(id)
  if (!session) throw RequestError.sessionNotFound(id)
  return session
}

/** 只认磁盘上的会话：没发过消息的会话找不到 */
function reopenSession(id) {
  if (!/^[0-9a-f-]+$/.test(id) || !existsSync(sessionFile(id))) {
    throw RequestError.sessionNotFound(id)
  }
  const session = JSON.parse(readFileSync(sessionFile(id), 'utf8'))
  sessions.set(id, session)
  return session
}

// ---- 可选项 ----

function configOptions(values = {}) {
  const all = (scenario.options ?? DEFAULT_OPTIONS).map((option) => ({
    ...option,
    type: 'select',
    currentValue: values[option.id] ?? option.currentValue,
  }))
  const link = scenario.linkedReset
  const linked = all.some((o) => o.id === link?.when.option && o.currentValue === link.when.value)
  return linked ? all.filter((o) => o.id !== link.drop) : all
}

function setOption({ sessionId, configId, value }) {
  const session = findSession(sessionId)
  const option = configOptions(session.values).find((o) => o.id === configId)
  // 和真实适配器一样，不说是哪一项
  if (!option?.options.some((o) => o.value === value)) throw RequestError.invalidParams()
  session.values[configId] = value
  const shown = configOptions(session.values)
  const drop = scenario.linkedReset?.drop
  if (drop && !shown.some((o) => o.id === drop)) delete session.values[drop]
  save(session)
  return { configOptions: shown }
}

// ---- 线路和日志 ----

const sentMethods = new Map() // 我们发出的请求：id -> { method, params }
const receivedMethods = new Map() // 对方发来的请求：id -> method

function record(message) {
  const answered = 'method' in message ? undefined : sentMethods.get(message.id)
  const entry = {
    pid: process.pid,
    kind: answered ? 'response' : 'id' in message ? 'request' : 'notification',
    method: message.method ?? answered?.method,
    params: message.params ?? answered?.params,
    result: message.result,
    error: message.error,
  }
  appendFileSync(join(stateDir, 'log.jsonl'), `${JSON.stringify(entry)}\n`)
}

/** 写到标准输出的字节都写完了才算数，exit 步骤靠这一点不丢消息 */
const stdout = new WritableStream({
  write: (chunk) =>
    new Promise((done, failed) =>
      process.stdout.write(chunk, (error) => (error ? failed(error) : done())),
    ),
})
const wire = ndJsonStream(stdout, Readable.toWeb(process.stdin))

const incoming = wire.readable.pipeThrough(
  new TransformStream({
    transform(message, controller) {
      record(message)
      if ('method' in message && 'id' in message) receivedMethods.set(message.id, message.method)
      controller.enqueue(message)
    },
  }),
)

const outgoing = new WritableStream({
  async write(message) {
    if ('method' in message && 'id' in message) sentMethods.set(message.id, message)
    const writer = wire.writable.getWriter()
    try {
      await writer.write(message)
    } finally {
      writer.releaseLock()
    }
    if (!('method' in message)) afterResponse(receivedMethods.get(message.id))
  },
})

// ---- 登录状态：initialize 之后过一会儿才知道 ----

const authState = scenario.auth?.state ?? 'authenticated'
let authKnown = false
let authTimer

function announceAuth() {
  if (authKnown) return
  authKnown = true
  clearTimeout(authTimer)
  const label = scenario.auth?.plan ?? 'Fake account'
  const accounts = authState === 'authenticated' ? [{ label, active: true, email: EMAIL }] : []
  void connection.client.notify(methods.client.auth.statusUpdate, { state: authState, accounts })
}

// initialize 之后第一个请求应答完就推送，这样马上查状态一定得到 unknown
function afterResponse(method) {
  if (method === 'initialize') {
    authTimer = setTimeout(announceAuth, AUTH_PUSH_FALLBACK_MS).unref()
  } else if (method) {
    announceAuth()
  }
}

function requireSignedIn() {
  if (authState === 'unauthenticated') throw RequestError.authRequired()
}

// ---- 演剧本 ----

const running = new Map() // sessionId -> 进行中的回合

function send(session, update) {
  return connection.client.notify(methods.client.session.update, {
    sessionId: session.id,
    update,
  })
}

const findTool = (session, toolCallId) =>
  session.history.findLast((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === toolCallId)

async function updateTool(session, tool, changes) {
  Object.assign(tool, changes)
  save(session)
  await send(session, {
    sessionUpdate: 'tool_call_update',
    toolCallId: tool.toolCallId,
    ...changes,
  })
}

async function playTool(session, turn, step) {
  const detail = {
    ...(step.command && { rawInput: step.command }),
    ...(step.diffs && {
      content: step.diffs.map((diff) => ({ type: 'diff', ...diff })),
      locations: step.diffs.map((diff) => ({ path: diff.path })),
    }),
  }
  let tool = turn.tools.get(step.id)
  let titles = step.titles
  if (!tool) {
    if (titles.length === 0) die(`tool "${step.id}" needs a title when it first appears`)
    tool = {
      sessionUpdate: 'tool_call',
      toolCallId: step.id,
      kind: step.kind,
      title: titles[0],
      status: 'in_progress',
      ...detail,
    }
    titles = titles.slice(1)
    turn.tools.set(step.id, tool)
    session.history.push(tool)
    save(session)
    await send(session, { ...tool })
  } else if (Object.keys(detail).length > 0) {
    await updateTool(session, tool, detail)
  }
  for (const title of titles) await updateTool(session, tool, { title })
  if (step.status) await updateTool(session, tool, { status: step.status })
}

async function askPermission(session, turn, step) {
  const tool = findTool(session, step.toolId)
  if (step.withCommand && !tool?.rawInput) die(`no command for tool "${step.toolId}"`)
  // 没有对应的工具调用，就是只有标题的那种审批（放宽沙箱权限）
  const toolCall = {
    toolCallId: step.toolId,
    title: step.title,
    status: 'pending',
    ...(tool && { kind: tool.kind }),
    ...(tool?.locations && { locations: tool.locations }),
    ...(step.withCommand && { rawInput: tool.rawInput }),
  }
  const answer = connection.client.request(methods.client.session.requestPermission, {
    sessionId: session.id,
    toolCall,
    options: PERMISSION_OPTIONS,
  })
  // 取消时不等回答；回答晚到也照样记进日志
  answer.catch(() => {})
  await Promise.race([answer, turn.cancelled])
}

/** 子进程留在我们的进程组里，不理 SIGTERM；装好处理之后才写 pidFile */
async function spawnOrphan(pidFile) {
  const code = `
    const fs = require('node:fs')
    process.on('SIGTERM', () => {})
    fs.writeFileSync(process.argv[1] + '.tmp', String(process.pid))
    fs.renameSync(process.argv[1] + '.tmp', process.argv[1])
    setInterval(() => {}, 60000)`
  spawn(process.execPath, ['-e', code, pidFile], { stdio: 'ignore' }).unref()
  while (!existsSync(pidFile)) await sleep(GATE_POLL_MS)
}

async function playStep(session, turn, step) {
  switch (step.do) {
    case 'message':
      for (const text of step.parts) {
        if (turn.abort.signal.aborted) return
        const update = {
          sessionUpdate: 'agent_message_chunk',
          messageId: step.id,
          content: { type: 'text', text },
        }
        session.history.push(update)
        save(session)
        await send(session, update)
      }
      return
    case 'tool':
      return playTool(session, turn, step)
    case 'permission':
      return askPermission(session, turn, step)
    case 'gate': {
      const file = resolve(baseDir, step.file)
      const { signal } = turn.abort
      while (!signal.aborted && !existsSync(file)) {
        await sleep(GATE_POLL_MS, undefined, { signal }).catch(() => {})
      }
      return
    }
    case 'wait':
      return turn.cancelled
    case 'ignore_cancel':
      turn.ignoresCancel = true
      return
    case 'hang':
      // 取消也叫不醒它
      return new Promise(() => {})
    case 'exit':
      process.exit(step.code)
      return
    case 'spawn_orphan':
      return spawnOrphan(resolve(baseDir, step.pidFile))
    case 'title':
      return send(session, { sessionUpdate: 'session_info_update', title: step.title })
    case 'usage':
      return send(session, { sessionUpdate: 'usage_update', used: step.used, size: step.size })
    case 'fail':
      throw RequestError.internalError(undefined, step.message)
  }
}

function startTurn() {
  const abort = new globalThis.AbortController()
  const cancelled = new Promise((done) => abort.signal.addEventListener('abort', () => done()))
  return { abort, cancelled, ignoresCancel: false, tools: new Map() }
}

async function playTurn({ sessionId, prompt }) {
  const session = findSession(sessionId)
  if (running.has(sessionId)) throw RequestError.invalidRequest(undefined, 'a turn is running')
  const turn = startTurn()
  running.set(sessionId, turn)
  try {
    const number = ++session.turns
    for (const content of prompt) {
      session.history.push({
        sessionUpdate: 'user_message_chunk',
        messageId: `user-${number}`,
        content,
      })
    }
    save(session)
    const steps = scenario.turns?.[number - 1] ?? [
      { do: 'message', id: `fake-reply-${number}`, parts: ['Done.'] },
    ]
    for (const step of steps) {
      if (turn.abort.signal.aborted) break
      await playStep(session, turn, step)
    }
    if (!turn.abort.signal.aborted) return { stopReason: 'end_turn', usage: USAGE }
    for (const tool of turn.tools.values()) {
      if (tool.status === 'in_progress') await updateTool(session, tool, { status: 'failed' })
    }
    return { stopReason: 'cancelled', usage: USAGE }
  } finally {
    running.delete(sessionId)
  }
}

async function replay(session) {
  for (const update of session.history) {
    // 被打断的工具调用在重放里是失败
    const interrupted = update.sessionUpdate === 'tool_call' && update.status === 'in_progress'
    await send(session, interrupted ? { ...update, status: 'failed' } : update)
  }
}

// ---- 请求处理 ----

function initialize() {
  if (scenario.startup === 'hang') return new Promise(() => {})
  return {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { options: {}, resume: {} },
      auth: { status: {} },
    },
    authMethods: [],
    agentInfo: { name: 'fake-agent', version: '0.0.0' },
  }
}

const connection = agent()
  .onRequest(methods.agent.initialize, initialize)
  .onRequest(methods.agent.auth.status, () => ({ state: authKnown ? authState : 'unknown' }))
  .onRequest(methods.agent.session.options, () => ({ configOptions: configOptions() }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    requireSignedIn()
    return { sessionId: createSession(params.cwd).id, configOptions: configOptions() }
  })
  .onRequest(methods.agent.session.load, async ({ params }) => {
    requireSignedIn()
    const session = reopenSession(params.sessionId)
    await replay(session)
    return { configOptions: configOptions(session.values) }
  })
  .onRequest(methods.agent.session.resume, ({ params }) => {
    requireSignedIn()
    return { configOptions: configOptions(reopenSession(params.sessionId).values) }
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => setOption(params))
  .onRequest(methods.agent.session.prompt, ({ params }) => playTurn(params))
  .onNotification(methods.agent.session.cancel, ({ params }) => {
    const turn = running.get(params.sessionId)
    if (turn && !turn.ignoresCancel) turn.abort.abort()
  })
  .connect({ readable: incoming, writable: outgoing })

// 和真实适配器一样，输入关掉就退出
void connection.closed.then(() => process.exit(0))
