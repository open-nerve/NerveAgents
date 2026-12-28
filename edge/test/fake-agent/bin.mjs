// 假的编码 agent：经标准输入输出讲 ACP v1，按剧本应答。剧本的类型见 scenario.ts
//
// 有几处为了写测试方便，比真实的宽松。客户端在这些地方做错了，回合照样能走完，
// 所以测试要查 log()，不能只看回合结果：
// - 待回答的审批一直没人回答，取消时回合照样结束
// - 审批回答什么 optionId 都接受
// - 消息片段先存盘再发，客户端没收到的部分，重放时也有
// - session/load 和 session/resume 不看 cwd
// - 两个进程同时用一个会话，会互相覆盖会话文件；真实的不让第二个打开，报 -32600
// - 发过消息的会话就存盘；真实的只算交给了模型的，只发过 /status 这类命令的，进程一关就找不到
// - 用户消息原样重放；真实的有几种会变样：适配器自己执行的命令（/compact、/review 这些）没有，或者是别的话，
//   照 Codex 桌面版附件格式写的（# Files mentioned by the user:）拆成链接和文字
// - 输入一关就退出，除非剧本写了 linger；真实的总要再过 2 秒，它起的 CLI 早就没了
// - 真实的还会推送命令列表、额度、只有 _meta 的会话信息，这里不推
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { Readable } from 'node:stream'
import { TransformStream, WritableStream } from 'node:stream/web'
import { clearTimeout, setInterval, setTimeout } from 'node:timers'
import { setTimeout as sleep } from 'node:timers/promises'
import { agent, methods, ndJsonStream, RequestError } from '@agentclientprotocol/sdk'

// 客户端只听不问时，隔这么久推送登录状态
const AUTH_PUSH_FALLBACK_MS = 1000
const GATE_POLL_MS = 10
const EMAIL = 'fake-user@example.com'
const USAGE = { totalTokens: 30, inputTokens: 20, outputTokens: 10 }
const REJECT = 'no'
const PERMISSION_OPTIONS = [
  { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'yes-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: REJECT, name: 'Reject', kind: 'reject_once' },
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

/** 剧本写错了。驱动不记录适配器的标准错误，所以原因还要写进状态目录，由 log() 和 cleanup() 抛出 */
function die(message) {
  writeSync(2, `fake-agent: ${message}\n`)
  const { FAKE_AGENT_STATE: dir } = process.env
  if (dir) {
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'mistakes.log'), `${message}\n`)
  }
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
  (v.oldText === null || isString(v.oldText)) &&
  (v.kind === undefined || v.kind === 'delete')
const isChoice = (c) => isObject(c) && isString(c.value) && isString(c.name)
const isGroup = (g) => isObject(g) && isString(g.group) && listOf(isChoice)(g.options)
const isOption = (v) =>
  isObject(v) &&
  [v.id, v.name, v.category, v.currentValue].every(isString) &&
  listOf((c) => isChoice(c) || isGroup(c))(v.options)
const isAuth = (v) =>
  isObject(v) && ['authenticated', 'unauthenticated', 'not_required', 'unknown'].includes(v.state)
const ERROR_KEYS = ['options', 'newSession', 'setOption', 'authStatus']
const isErrors = (v) =>
  isObject(v) &&
  Object.entries(v).every(([key, e]) => ERROR_KEYS.includes(key) && isString(e?.message))
const isLink = (v) =>
  isObject(v) && isString(v.drop) && isString(v.when?.option) && isString(v.when?.value)

const STEP_FIELDS = {
  message: { id: optional(isString), parts: isStrings },
  tool: {
    id: isString,
    kind: isString,
    titles: isStrings,
    status: optional((v) => v === 'completed' || v === 'failed'),
    command: optional((v) => isObject(v) && isString(v.command) && isString(v.cwd)),
    diffs: optional(listOf(isDiff)),
    wire: optional(isObject),
  },
  permission: {
    toolId: optional(isString),
    title: optional(isString),
    withCommand: optional((v) => v === !!v),
    withdrawOn: optional(isString),
    noWait: optional((v) => v === !!v),
    wire: optional(isObject),
    wireAround: optional(isObject),
  },
  gate: { file: isString },
  wait: {},
  ignore_cancel: {},
  hang: {},
  exit: { code: isInteger },
  spawn_orphan: {
    pidFile: isString,
    ownGroup: optional((v) => v === !!v),
    holdOutput: optional((v) => v === !!v),
    speakOn: optional(isString),
  },
  title: { title: isString },
  usage: { used: isInteger, size: isInteger },
  fail: {
    message: optional(isString),
    details: optional(isString),
    dataMessage: optional(isString),
  },
  set_option: { option: isString, value: isString },
  after_turn: { steps: Array.isArray },
}

const SCENARIO_FIELDS = {
  cliVersion: optional(isString),
  auth: optional(isAuth),
  errors: optional(isErrors),
  options: optional(listOf(isOption)),
  linkedReset: optional(isLink),
  turns: optional(listOf(Array.isArray)),
  startup: optional((v) => v === 'hang' || v === 'exit'),
  protocolVersion: optional(isInteger),
  replayGapMs: optional(isInteger),
  silentOn: optional((v) => v === 'setOption'),
  holdSetOption: optional(isString),
  replayExitAfter: optional(isInteger),
  linger: optional((v) => isInteger(v) || v === 'never'),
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
  if (name === 'after_turn') step.steps.forEach(checkStep)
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

function agentError({ message, details, dataMessage }) {
  const data = {
    ...(details !== undefined && { details }),
    ...(dataMessage !== undefined && { message: dataMessage }),
  }
  return RequestError.internalError(Object.keys(data).length > 0 ? data : undefined, message)
}

function failIfAsked(what) {
  const error = scenario.errors?.[what]
  if (error) throw agentError(error)
}

async function setOption({ sessionId, configId, value }) {
  if (scenario.silentOn === 'setOption') return new Promise(() => {})
  failIfAsked('setOption')
  const session = findSession(sessionId)
  const option = configOptions(session.values).find((o) => o.id === configId)
  // 和真实适配器一样，不说是哪一项
  const choices = option?.options.flatMap((o) => o.options ?? [o])
  if (!choices?.some((o) => o.value === value)) throw RequestError.invalidParams()
  session.values[configId] = value
  const shown = configOptions(session.values)
  const drop = scenario.linkedReset?.drop
  if (drop && !shown.some((o) => o.id === drop)) delete session.values[drop]
  save(session)
  if (value === scenario.holdSetOption) {
    await new Promise((release) => held.push(release))
    return { configOptions: shown }
  }
  // 和真实适配器一样，我们改的也先推一次整套
  await send(session, { sessionUpdate: 'config_option_update', configOptions: shown })
  return { configOptions: shown }
}

// ---- 线路和日志 ----

const sentMethods = new Map() // 我们发出的请求：id -> { method, params }
const receivedMethods = new Map() // 对方发来的请求：id -> method
const reopened = new Map() // 应答发出后还要补发用量的 session/load 和 session/resume：id -> 会话
const followUps = new Map() // 应答发出后还要接着演的回合：id -> 演它的函数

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
  appendLog(entry)
}

function appendLog(entry) {
  appendFileSync(join(stateDir, 'log.jsonl'), `${JSON.stringify(entry)}\n`)
}

/** 剧本里的 "$nest:层数" */
const nest = (_, depth) => '['.repeat(depth) + ']'.repeat(depth)

/** 写到标准输出的字节都写完了才算数，exit 步骤靠这一点不丢消息 */
const stdout = new WritableStream({
  write: (chunk) =>
    new Promise((done, failed) => {
      const line = new globalThis.TextDecoder().decode(chunk).replace(/"\$nest:(\d+)"/g, nest)
      process.stdout.write(line, (error) => (error ? failed(error) : done()))
    }),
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
    if (!('method' in message)) afterResponse(message.id)
  },
})

// ---- 登录状态：initialize 之后过一会儿才知道 ----

const authState = scenario.auth?.state ?? 'authenticated'
let authKnown = scenario.auth?.immediate === true
let authTimer

function announceAuth() {
  if (authKnown || authState === 'unknown') return
  authKnown = true
  clearTimeout(authTimer)
  const label = scenario.auth?.plan ?? 'Fake account'
  const accounts = authState === 'authenticated' ? [{ label, active: true, email: EMAIL }] : []
  void connection.client.notify(methods.client.auth.statusUpdate, { state: authState, accounts })
}

// initialize 之后第一个请求应答完就推送，这样马上查状态一定得到 unknown
function afterResponse(id) {
  const method = receivedMethods.get(id)
  if (method === 'initialize') {
    authTimer = setTimeout(announceAuth, AUTH_PUSH_FALLBACK_MS).unref()
  } else if (method) {
    announceAuth()
  }
  const session = reopened.get(id)
  if (reopened.delete(id) && session.usage) void send(session, usageUpdate(session))
  if (method === 'auth/status' && scenario.auth?.exitAfterStatus) process.exit(0)
  const followUp = followUps.get(id)
  if (followUps.delete(id)) void followUp()
}

function requireSignedIn() {
  if (authState === 'unauthenticated') throw RequestError.authRequired()
}

// ---- 演剧本 ----

const running = new Map() // sessionId -> 进行中的回合
const held = [] // 扣着的应答，下一条消息到来时放出

function send(session, update) {
  return connection.client.notify(methods.client.session.update, {
    sessionId: session.id,
    update,
  })
}

const titleUpdate = ({ title }) => ({ sessionUpdate: 'session_info_update', title })
const usageUpdate = ({ usage }) => ({ sessionUpdate: 'usage_update', ...usage })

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
      content: step.diffs.map(({ kind, ...diff }) => ({
        ...{ type: 'diff', ...diff },
        _meta: { kind: kind ?? (diff.oldText === null ? 'add' : 'update') },
      })),
      locations: step.diffs.map((diff) => ({ path: diff.path })),
    }),
    ...step.wire,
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
  for (const title of titles) {
    if (turn.abort.signal.aborted) return
    await updateTool(session, tool, { title })
  }
  if (step.status && !turn.abort.signal.aborted) {
    await updateTool(session, tool, { status: step.status })
  }
}

/** 文件出现或 signal 中止时返回 */
async function untilExists(file, signal) {
  while (!signal.aborted && !existsSync(file)) {
    await sleep(GATE_POLL_MS, undefined, { signal }).catch(() => {})
  }
}

async function askPermission(session, turn, step) {
  const tool = turn.tools.get(step.toolId)
  if (step.toolId !== undefined && !tool) die(`no tool call "${step.toolId}" in this turn`)
  if (step.withCommand && !tool?.rawInput) die(`no command for tool "${step.toolId}"`)
  const toolCall = {
    toolCallId: step.toolId ?? `fake-permission-${randomUUID()}`,
    title: step.title,
    status: 'pending',
    ...(tool && { kind: tool.kind }),
    ...(tool?.locations && { locations: tool.locations }),
    ...(step.withCommand && { rawInput: tool.rawInput }),
    ...step.wire,
  }
  const params = {
    ...{ sessionId: session.id, toolCall, options: PERMISSION_OPTIONS },
    ...step.wireAround,
  }
  const withdrawal = new globalThis.AbortController()
  const answer = connection.client.request(methods.client.session.requestPermission, params, {
    cancellationSignal: withdrawal.signal,
    stopWaitingOnCancel: true,
  })
  // 和真实适配器一样，拒绝了整个回合就停下。取消时不等回答；回答晚到也照样记进日志
  answer.then(
    ({ outcome }) => {
      if (outcome.optionId === REJECT) turn.abort.abort()
    },
    () => {},
  )
  if (step.noWait) return
  const ends = [answer, turn.cancelled]
  const watching = new globalThis.AbortController()
  if (step.withdrawOn !== undefined) {
    const file = resolve(baseDir, step.withdrawOn)
    ends.push(untilExists(file, watching.signal).then(() => 'withdraw'))
  }
  const first = await Promise.race(ends)
  watching.abort()
  if (first !== 'withdraw') return
  withdrawal.abort() // 发 $/cancel_request；回答已经到了的话什么也不做
  await answer.catch((error) => {
    if (error.code !== -32800) throw error
    const method = methods.client.session.requestPermission
    appendLog({ pid: process.pid, kind: 'withdrawn', method, params })
  })
}

/** 子进程默认留在我们的进程组里，不理 SIGTERM；装好处理之后才写 pidFile */
/** 子进程要往管道里写的两行：一段文字和一个审批请求 */
function lateLines(session) {
  const update = {
    sessionUpdate: 'agent_message_chunk',
    messageId: 'late',
    content: { type: 'text', text: 'from the pipe' },
  }
  const messages = [
    { method: methods.client.session.update, params: { sessionId: session.id, update } },
    {
      id: 'late-permission',
      method: methods.client.session.requestPermission,
      params: {
        sessionId: session.id,
        toolCall: { toolCallId: 'late-tool', title: 'late', status: 'pending' },
        options: PERMISSION_OPTIONS,
      },
    },
  ]
  return messages.map((m) => `${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`).join('')
}

async function spawnOrphan(session, turn, step) {
  const pidFile = resolve(baseDir, step.pidFile)
  const speakOn = step.speakOn === undefined ? '' : resolve(baseDir, step.speakOn)
  const holds = step.ownGroup || step.holdOutput
  const code = `
    const fs = require('node:fs')
    process.on('SIGTERM', () => {})
    fs.writeFileSync(process.argv[1] + '.tmp', String(process.pid))
    fs.renameSync(process.argv[1] + '.tmp', process.argv[1])
    const [speakOn, lines] = process.argv.slice(3)
    const speak = setInterval(() => {
      if (!speakOn || !fs.existsSync(speakOn)) return
      clearInterval(speak)
      process.stdout.write(lines)
    }, 10)
    setInterval(() => {}, 60000)`
  const failed = (reason) => die(`spawn_orphan could not write ${pidFile}: ${reason}`)
  // 上一次留下的 pidFile 会让这一次以为子进程已经就绪
  try {
    rmSync(pidFile, { force: true })
  } catch (error) {
    failed(error.message)
  }
  // token 只出现在这个子进程的命令行里，cleanup() 靠它认人
  const token = randomUUID()
  const argv = ['-e', code, pidFile, token, speakOn, lateLines(session)]
  const child = spawn(process.execPath, argv, {
    detached: step.ownGroup === true,
    stdio: holds ? ['ignore', 'inherit', 'ignore'] : 'ignore',
  })
  let failure
  child.on('error', (error) => (failure = error.message))
  child.on('exit', (status, signal) => (failure = `it exited with ${signal ?? status}`))
  child.unref()
  if (child.pid) {
    const line = JSON.stringify({ pid: child.pid, token })
    appendFileSync(join(stateDir, 'orphans.jsonl'), `${line}\n`)
  }
  while (!existsSync(pidFile) && !turn.abort.signal.aborted) {
    if (failure) failed(failure)
    await sleep(GATE_POLL_MS)
  }
}

/** 实时一段一段发，存下来的是每条消息的整段文字，和真实适配器重放的一样 */
function storeChunk(session, turn, update) {
  const stored = turn.messages.get(update.messageId)
  if (stored) {
    stored.content.text += update.content.text
  } else {
    const copy = { ...update, content: { ...update.content } }
    turn.messages.set(update.messageId, copy)
    session.history.push(copy)
  }
  save(session)
}

async function playStep(session, turn, step) {
  switch (step.do) {
    case 'message':
      for (const text of step.parts) {
        if (turn.abort.signal.aborted) return
        const update = {
          sessionUpdate: 'agent_message_chunk',
          ...(step.id !== undefined && { messageId: step.id }),
          content: { type: 'text', text },
        }
        // 没有编号的是适配器自己说的，重放时没有
        if (step.id !== undefined) storeChunk(session, turn, update)
        await send(session, update)
      }
      return
    case 'tool':
      return playTool(session, turn, step)
    case 'permission':
      return askPermission(session, turn, step)
    case 'gate':
      return untilExists(resolve(baseDir, step.file), turn.abort.signal)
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
      return spawnOrphan(session, turn, step)
    case 'title':
      session.title = step.title
      save(session)
      return send(session, titleUpdate(session))
    case 'usage':
      session.usage = { used: step.used, size: step.size }
      save(session)
      return send(session, usageUpdate(session))
    case 'fail':
      throw agentError(step)
    case 'set_option':
      session.values[step.option] = step.value
      save(session)
      return send(session, {
        sessionUpdate: 'config_option_update',
        configOptions: configOptions(session.values),
      })
    case 'after_turn':
      turn.after = step.steps
      return
  }
}

function startTurn() {
  const abort = new globalThis.AbortController()
  const cancelled = new Promise((done) => abort.signal.addEventListener('abort', () => done()))
  return { abort, cancelled, ignoresCancel: false, tools: new Map(), messages: new Map() }
}

function followUp(session, turn) {
  return async () => {
    for (const step of turn.after) await playStep(session, turn, step)
  }
}

async function playTurn({ sessionId, prompt }, requestId) {
  const session = findSession(sessionId)
  if (held.length > 0) {
    for (const release of held.splice(0)) release()
    // 让扣着的应答排在本回合的任何消息前面
    await sleep(0)
  }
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
    if (turn.after) followUps.set(requestId, followUp(session, turn))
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
  if (session.title !== undefined) await send(session, titleUpdate(session))
  for (const [sent, update] of session.history.entries()) {
    if (sent === scenario.replayExitAfter) process.exit(1)
    // 被打断的工具调用在重放里是失败
    const interrupted = update.sessionUpdate === 'tool_call' && update.status === 'in_progress'
    if (scenario.replayGapMs) await sleep(scenario.replayGapMs)
    await send(session, interrupted ? { ...update, status: 'failed' } : update)
  }
}

// ---- 请求处理 ----

function initialize() {
  if (scenario.startup === 'hang') return new Promise(() => {})
  return {
    protocolVersion: scenario.protocolVersion ?? 1,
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
  .onRequest(methods.agent.auth.status, () => {
    failIfAsked('authStatus')
    if (scenario.auth?.pushFirst && !authKnown) {
      announceAuth()
      return { state: 'unknown' }
    }
    return { state: authKnown ? authState : 'unknown' }
  })
  .onRequest(methods.agent.session.options, () => {
    failIfAsked('options')
    return { configOptions: configOptions() }
  })
  .onRequest(methods.agent.session.new, ({ params }) => {
    requireSignedIn()
    failIfAsked('newSession')
    return { sessionId: createSession(params.cwd).id, configOptions: configOptions() }
  })
  .onRequest(methods.agent.session.load, async ({ params, requestId }) => {
    requireSignedIn()
    const session = reopenSession(params.sessionId)
    await replay(session)
    reopened.set(requestId, session)
    return { configOptions: configOptions(session.values) }
  })
  .onRequest(methods.agent.session.resume, ({ params, requestId }) => {
    requireSignedIn()
    const session = reopenSession(params.sessionId)
    reopened.set(requestId, session)
    return { configOptions: configOptions(session.values) }
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => setOption(params))
  .onRequest(methods.agent.session.prompt, ({ params, requestId }) => playTurn(params, requestId))
  .onNotification(methods.agent.session.cancel, ({ params }) => {
    const turn = running.get(params.sessionId)
    if (turn && !turn.ignoresCancel) turn.abort.abort()
  })
  .connect({ readable: incoming, writable: outgoing })

// 和真实适配器一样，输入关掉就退出
void connection.closed.then(async () => {
  const { linger } = scenario
  if (linger === 'never') {
    // 驱动没有收掉它，测试也已经清理了：不能一直留在机器上
    setInterval(() => existsSync(scenarioPath) || process.exit(0), 200)
    return
  }
  if (linger !== undefined) {
    await sleep(linger)
    writeFileSync(join(baseDir, 'saved'), '')
  }
  process.exit(0)
})
