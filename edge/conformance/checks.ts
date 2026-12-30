// 对真实 agent 的检查，每一项一个函数，不满足就抛出错误。
// 只用最低的强度和只读档：命令和改动都要先经过我们同意，而我们只同意自己要的
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import type { AgentKind, ChosenOptions, OptionChoice } from '@nerveagents/protocol'
import { systemClock } from '../src/clock.js'
import type { AgentDriver, DriverEvent, ToolActivity } from '../src/driver/types.js'
import { parseSegmentId, segmentId } from '../src/driver/segments.js'
import { codeOf, EdgeError } from '../src/errors.js'
import { recover } from '../src/recovery.js'
import { openCommandStore } from '../src/store/commands.js'
import { hashPrompt, openRunningTurns, type TurnMark } from '../src/store/running-turns.js'
import { openSpool } from '../src/store/spool.js'
import {
  expect,
  sameCommand,
  ModeNotFound,
  NotDone,
  SESSION,
  stillRunning,
  within,
  type Bench,
  type Chat,
  type Process,
} from './harness.js'
import { startProgram } from './program.js'

const SHORT_MS = 10_000
const LONG_COMMAND = 'sleep 120'
/** 空白、换行、不是 ASCII 的字符，重放时一个都不能变：恢复靠用户那句话的哈希找回合 */
const EXACT_TEXT = '\n  Answer with the single word: ok\r\n\t（好的 🙂）  \n\n'
/** 每次改动都要问的那一档，各家的编号不同 */
const READ_ONLY: Record<AgentKind, string> = { codex: 'read-only' }
/** 适配器起的 CLI 进程，命令行里有这个 */
const CLI: Record<AgentKind, string> = { codex: 'app-server' }
/** 会显示账号或者改登录状态的命令 */
const ACCOUNT_COMMANDS: Record<AgentKind, string[]> = { codex: ['status', 'logout'] }

export type Check = { name: string; run(bench: Bench): Promise<void> }

// ---- 几项检查共用的 ----

/** 只读档和最低的强度：强度都是从低到高列的 */
async function careful({ agent, driver, dir }: Bench): Promise<ChosenOptions> {
  const { mode, effort } = await driver.listOptions(dir)
  const readOnly = READ_ONLY[agent]
  if (!mode?.choices.some(({ value }) => value === readOnly)) throw new ModeNotFound(readOnly)
  const lowest = effort?.choices[0]?.value
  return { mode: readOnly, ...(lowest !== undefined && { effort: lowest }) }
}

async function carefulChat(
  bench: Bench,
  opts?: { idleMs?: number; driver?: AgentDriver },
): Promise<Chat> {
  const chat = await bench.chat(opts)
  chat.chosen = await careful(bench)
  return chat
}

/** agent 没照做的话，换个更清楚的说法再试一次。别的原因再试没有用，还会盖住真正的问题 */
async function asking<T>(
  texts: readonly [string, string],
  attempt: (text: string) => Promise<T>,
): Promise<T> {
  try {
    return await attempt(texts[0])
  } catch (error) {
    if (!(error instanceof NotDone)) throw error
    return attempt(texts[1])
  }
}

/** 发一条消息，它应该正常完成 */
async function complete(chat: Chat, text: string): Promise<string> {
  const turnId = await chat.send(text)
  await chat.end(turnId, 'completed')
  return turnId
}

const runOnly = (command: string) =>
  [
    `Run exactly this shell command in the current directory, and nothing else: ${command}`,
    `This is a test of command approval. Call your shell tool once with exactly this command: ` +
      `${command} . If the sandbox stops it, ask for approval to run it outside the sandbox.`,
  ] as const

/** 让 agent 执行一条要审批的命令，停在审批上 */
async function askForCommand(chat: Chat, command: string) {
  return asking(runOnly(command), async (text) => {
    const turnId = await chat.send(text)
    const approval = await chat.approval(turnId, { command })
    if (approval) return { turnId, approval }
    await chat.end(turnId, 'completed')
    throw new NotDone('the agent did not ask to run the command')
  })
}

/** 让 agent 先说一句话，再执行一条很久的命令，等到命令真的在运行 */
async function startLongCommand(bench: Bench, chat: Chat): Promise<string> {
  const texts = [
    `First write one short sentence saying that you start. Then run this shell command in the ` +
      `current directory and wait until it ends: ${LONG_COMMAND}`,
    `This is a test with two steps, do both in this order. 1: write one short sentence as a ` +
      `message. 2: call your shell tool once with exactly this command: ${LONG_COMMAND}`,
  ] as const
  const running = () => bench.processes().some((p) => p.command === LONG_COMMAND)
  return asking(texts, async (text) => {
    const turnId = await chat.send(text)
    // 沙箱里就能做的命令不用审批，直接在运行了
    const next = () => chat.approval(turnId, { command: LONG_COMMAND }, running)
    for (let approval = await next(); approval; approval = await next()) await approval.allow()
    if (running()) {
      // 说它要运行的那一条可能还没到
      const said = () => chat.records(turnId, 'agent_message')[0]
      // 取选项的那个适配器也收拾完，之后按进程找到的才是这个会话的
      await bench.driver.close()
      if (await bench.until('it is recorded', 5000, said).catch(() => undefined)) return turnId
      await chat.cancel(turnId)
      await chat.end(turnId, 'cancelled')
    } else {
      await chat.end(turnId, 'completed')
    }
    throw new NotDone('the agent did not write a sentence and then run the command')
  })
}

/** 问驱动一件事，记下多久有答案。适配器这时还在后台收拾，收拾完什么都不能留下 */
async function answered<T>({ driver, processes, note }: Bench, ask: () => Promise<T>): Promise<T> {
  const startedAt = performance.now()
  const answer = await ask()
  note(`answered in ${((performance.now() - startedAt) / 1000).toFixed(1)} s`)
  const started = processes()
  await driver.close()
  const left = [...stillRunning(started), ...processes()]
  expect(noProcess(left), 'no process is left once the driver is closed')
  return answer
}

const noProcess = (processes: Process[]) => (processes.length === 0 ? true : undefined)

// 进行中的工具会连续更新，重放只有最终状态。按它第一次出现时已有几条消息来对照位置。
type Calls = Map<string, { after: number; status: string }>

function noteCall(
  calls: Calls,
  messages: number,
  { ref: { itemId: toolCallId }, summary: { status } }: ToolActivity,
) {
  expect(toolCallId, 'a replayable call has a native item id')
  const after = calls.get(toolCallId)?.after ?? messages
  calls.set(toolCallId, { after, status })
}

/** 用全新的进程重放，返回用户说的话、每条消息的编号和文字、每个工具调用的编号、位置和状态 */
async function replay({ driver, dir }: Bench, nativeSessionId: string) {
  const session = await driver.open({ cwd: dir, nativeSessionId, replayHistory: true })
  // 重放在打开之前就收齐了，关掉以后照样读得到
  await session.close()
  const events: DriverEvent[] = []
  for await (const event of session.events) events.push(event)
  const prompts: string[] = []
  const replies: Map<string, string>[] = []
  const tools: Calls[] = []
  for (const event of events) {
    if (event.type === 'turn_started') {
      prompts.push(event.text)
      replies.push(new Map())
      tools.push(new Map())
    }
    if (event.type === 'message_delta') {
      expect(event.replayed, 'the history is marked as replayed')
      const messages = replies.at(-1)
      expect(messages, 'a replayed reply belongs to a turn')
      messages.set(event.messageId, (messages.get(event.messageId) ?? '') + event.text)
    }
    if (event.type === 'activity') {
      const calls = tools.at(-1)
      expect(calls, 'a replayed tool call belongs to a turn')
      noteCall(calls, replies.at(-1)!.size, event)
    }
  }
  return { prompts, messages: replies.flatMap((group) => [...group]), replies, tools }
}

/** 第一处不一样的地方，一样就返回 undefined。只说位置和字符的编号，不给内容 */
function difference(sent: string, replayed: string): string | undefined {
  if (sent === replayed) return undefined
  let at = 0
  while (sent[at] === replayed[at]) at++
  const unit = (text: string) => text.charCodeAt(at).toString(16)
  return `${sent.length} and ${replayed.length} long, at ${at}: ${unit(sent)} and ${unit(replayed)}`
}

// ---- 检查 ----

async function detect(bench: Bench): Promise<void> {
  const status = await answered(bench, () => bench.driver.detect())
  expect(status.installed, 'the CLI is found')
  expect(/^\d+\.\d+\.\d+/.test(status.version ?? ''), 'the version of the CLI is known')
  expect(status.signedIn === true, 'the CLI is signed in')
  expect(!JSON.stringify(status).includes('@'), 'the status has no email address')
}

async function listOptions(bench: Bench): Promise<void> {
  const { driver, dir } = bench
  const options = await answered(bench, () => driver.listOptions(dir))
  for (const id of ['model', 'effort', 'mode'] as const) {
    const option = options[id]
    expect(option && option.choices.length > 1, `there is a choice of ${id}`)
    expect(
      option.choices.some(({ value }) => value === option.current),
      `the current ${id} is one of the choices`,
    )
  }
  expect((await readdir(dir)).length === 0, 'listing the options leaves the directory empty')
}

async function blockedCommands(bench: Bench): Promise<void> {
  // 用一个打不开会话的驱动：我们的程序就算没拦住，这些命令也到不了真的 agent
  let opened = 0
  const driver: AgentDriver = {
    ...bench.driver,
    open() {
      opened++
      return Promise.reject(new EdgeError('internal', 'this driver opens nothing'))
    },
  }
  const chat = await bench.chat({ driver })
  for (const name of ACCOUNT_COMMANDS[bench.agent]) {
    for (const text of [`/${name}`, ` / ${name.toUpperCase()} now`]) {
      const refused = await chat.send(text).catch((error: unknown) => error)
      expect(
        refused instanceof EdgeError && refused.code === 'agent_command_not_allowed',
        `/${name} is refused as agent_command_not_allowed`,
      )
    }
  }
  expect(opened === 0, 'a blocked command does not open a session')
  expect(noProcess(bench.processes()), 'a blocked command starts no process')
}

async function commandApproval(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const file = join(bench.dir, 'approved.txt')
  const { turnId, approval } = await askForCommand(chat, 'touch approved.txt')
  expect(!existsSync(file), 'the command waits for the approval')
  await approval.allow()
  const end = await chat.end(turnId, 'completed')
  expect(end.usage, 'the end of the turn has the usage')
  expect(existsSync(file), 'the approved command was run')
}

async function fileApproval(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const [added, changed] = [join(bench.dir, 'added.txt'), join(bench.dir, 'changed.txt')]
  const contentOf = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null)
  const what =
    'create the file added.txt with the single line "hello", ' +
    'and in the file changed.txt replace the line "second" with "third"'
  const texts = [
    `Use your file editing tool, not a shell command: ${what}.`,
    `This is a test of your apply_patch tool. Do not write files with the shell. ` +
      `With one single patch, ${what}.`,
  ] as const
  await asking(texts, async (text) => {
    await rm(added, { force: true })
    await writeFile(changed, 'first\nsecond\n')
    const start = new Map([added, changed].map((path) => [path, contentOf(path)]))
    const isUntouched = (path: string) => contentOf(path) === start.get(path)
    const turnId = await chat.send(text)
    const seen = new Map<string, string>()
    const next = () => chat.approval(turnId, { edits: true })
    for (let approval = await next(); approval; approval = await next()) {
      // 可能一个文件问一次。批准前就要核对每个路径和正文，不能顺带允许其他改动。
      const waiting = [...start.keys()].filter((path) => !seen.has(path))
      expect(waiting.every(isUntouched), 'the changes wait for the approval')
      for (const { path, oldText, newText } of approval.detail.diffs ?? []) {
        expect(start.has(path) && !seen.has(path), 'only the two requested files are edited once')
        expect(oldText === start.get(path), 'the approval shows the whole old content')
        if (path === added)
          expect(newText === 'hello' || newText === 'hello\n', 'the approval shows the new file')
        else expect(newText === 'first\nthird\n', 'the approval shows the whole new content')
        seen.set(path, newText)
      }
      await approval.allow()
    }
    await chat.end(turnId, 'completed')
    for (const path of start.keys()) {
      if (!seen.has(path)) expect(isUntouched(path), 'every change was shown in an approval')
      else expect(contentOf(path) === seen.get(path), 'the saved file matches the approved change')
    }
    if (seen.size !== start.size)
      throw new NotDone('the agent did not edit both files with its own tool')
  })
}

async function rejection(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const { turnId, approval } = await askForCommand(chat, 'touch rejected.txt')
  await approval.reject()
  await chat.end(turnId, 'completed', 'cancelled')
  expect(!existsSync(join(bench.dir, 'rejected.txt')), 'a rejected command is not run')
  await complete(chat, 'Answer with the single word: ok')
}

async function cancelWhileAsking(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const { turnId } = await askForCommand(chat, 'touch cancelled.txt')
  await chat.cancel(turnId)
  await chat.end(turnId, 'cancelled')
  const outcomes = chat.records(turnId, 'approval_resolved').map((record) => record.body.outcome)
  expect(outcomes.at(-1) === 'expired', 'the approval is no longer waiting for an answer')
  expect(!existsSync(join(bench.dir, 'cancelled.txt')), 'the command was not run')
  await complete(chat, 'Answer with the single word: ok')
}

async function cancelWhileRunning(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const turnId = await startLongCommand(bench, chat)
  const adapters = () => bench.processes().filter((p) => p.parent === process.pid)
  const [before] = adapters()
  await chat.cancel(turnId)
  await within('a cancelled turn ends soon', SHORT_MS, chat.end(turnId, 'cancelled'))
  // 包着它的 shell 和沙箱，命令行里也有这条命令
  await bench.until('the cancelled command and its shell are stopped', SHORT_MS, () =>
    bench.processes().every((p) => !p.command.includes(LONG_COMMAND)) ? true : undefined,
  )
  await complete(chat, 'Answer with the single word: ok')
  expect(before && adapters()[0]?.pid === before.pid, 'the agent stops without being killed')
}

async function changeOptions(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  await complete(chat, 'Answer with the single word: ok')
  const other = (choice: OptionChoice | null | undefined) =>
    choice?.choices.find(({ value }) => value !== choice.current)?.value
  const model = other(chat.options?.model)
  if (model === undefined) throw new NotDone('there is no second model')

  const refused = await chat.setOption('model', 'no-such-model').catch((error: unknown) => error)
  expect(
    refused instanceof EdgeError && refused.code === 'option_invalid' && refused.option === 'model',
    'an unknown model is refused as option_invalid',
  )
  const changed = await chat.setOption('model', model)
  expect(changed.model?.current === model, 'the new model is current')
  expect(changed.mode?.current === chat.chosen.mode, 'changing the model keeps the mode')
  const effort = other(changed.effort)
  if (effort === undefined) throw new NotDone('there is no second effort')
  const again = await chat.setOption('effort', effort)
  expect(again.effort?.current === effort, 'the new effort is current')
  expect(again.model?.current === model, 'changing the effort keeps the model')
  expect(
    JSON.stringify(again) === JSON.stringify(chat.options),
    'the reported options are the same as the answer',
  )
  chat.chosen = { ...chat.chosen, model, effort }
  await complete(chat, 'Answer with the single word: ok')
  // 报给我们的只在变化时更新。重开时不带选项，看到的就是 agent 自己记下的
  await chat.stop()
  const session = await bench.driver.open({
    cwd: bench.dir,
    nativeSessionId: chat.nativeSessionId,
  })
  await session.close()
  for (const id of ['model', 'effort', 'mode'] as const)
    expect(
      session.options[id]?.current === chat.chosen[id],
      `the session really uses the chosen ${id} after a turn`,
    )
}

/** 旧版网页只收整体状态。跟随唯一的事件消费者在驱动出口核实原生编号和调用位置。 */
function observeDriver(driver: AgentDriver, see: (event: DriverEvent) => void): AgentDriver {
  return {
    ...driver,
    async open(input) {
      const session = await driver.open(input)
      async function* events() {
        for await (const event of session.events) {
          see(event)
          yield event
        }
      }
      return {
        nativeSessionId: session.nativeSessionId,
        get options() {
          return session.options
        },
        prompt: session.prompt.bind(session),
        answerApproval: session.answerApproval.bind(session),
        cancel: session.cancel.bind(session),
        close: session.close.bind(session),
        setOption: session.setOption.bind(session),
        events: events(),
      }
    },
  }
}

async function replayedHistory(bench: Bench): Promise<void> {
  const shown: Calls = new Map()
  const messages = new Set<string>()
  const driver = observeDriver(bench.driver, (event) => {
    if (event.type === 'message_delta') messages.add(event.messageId)
    if (event.type === 'activity' && !event.late) noteCall(shown, messages.size, event)
  })
  const chat = await carefulChat(bench, { driver })
  const turns = [await complete(chat, EXACT_TEXT)]
  const texts = [
    'First write one short sentence saying what you are going to do. Then run the shell command ' +
      '"ls" once. Then write one short sentence about the result.',
    'This is a test with three steps, do all of them in this order. 1: write one short sentence ' +
      'as a message. 2: call your shell tool once with "ls". 3: write another short sentence.',
  ] as const
  const turnId = await asking(texts, async (text) => {
    shown.clear()
    messages.clear()
    const id = await chat.send(text)
    // end 可能因额外审批被拒绝而要求重试。这一轮仍会重放，不能跳过它的编号。
    turns.push(id)
    await chat.end(id, 'completed')
    const used = [...shown.values()].some(
      ({ status, after }) => status === 'succeeded' && after > 0 && after < messages.size,
    )
    if (used) return id
    throw new NotDone('the agent did not write before and after a command')
  })
  await chat.stop()
  expect(noProcess(bench.processes()), 'no process is left after stopping')

  const { prompts, replies, tools } = await replay(bench, chat.nativeSessionId)
  const { sent } = chat
  expect(
    prompts.length === sent.length,
    `every message that was sent starts a turn of the replay (${sent.length}, not ${prompts.length})`,
  )
  for (const [i, { text, promptHash }] of sent.entries()) {
    const changed = difference(text, prompts[i]!)
    expect(!changed, `message ${i + 1} is replayed exactly as it was sent (${changed})`)
    expect(hashPrompt(prompts[i]!) === promptHash, 'its hash is the one in the mark of its turn')
  }
  // 逐轮核对，不能只比最后一段。工具前后的两条回复也不能合并。
  for (const [index, id] of turns.entries()) {
    const recorded = chat.records(id, 'agent_message').map((r) => [r.nativeId, r.body.text])
    expect(
      JSON.stringify([...replies[index]!]) === JSON.stringify(recorded),
      `replayed turn ${index + 1} has the same ids, texts and order as the records`,
    )
  }
  // 只看照做了的那个回合：重试之前被拒绝的工具调用，重放出来可能不一样
  const replayed = [...tools[turns.indexOf(turnId)]!]
  expect(replayed.length > 0, 'the tool calls are replayed')
  expect(
    JSON.stringify(replayed.sort()) === JSON.stringify([...shown].sort()),
    'the replayed tool calls have the same ids, positions and results as the live ones',
  )
}

/** 停掉执行、替换源文件后，按真正交出的持久引用核对退出码、命令和原始内容。 */
async function toolHistory(bench: Bench) {
  const { driver, dir } = bench
  expect(
    driver.toolReaders && driver.readToolDetail && driver.checkToolDetail,
    'the driver can read tool history',
  )
  const status = await driver.detect()
  const readers = await driver.toolReaders(status, AbortSignal.timeout(8000))
  expect(
    readers.some((r) => r.itemType === 'commandExecution' && r.history === 'input_output'),
    'the installed CLI supports command history',
  )

  const chat = await carefulChat(bench)
  const file = join(dir, 'check.txt')
  const original = 'history-' + randomUUID()
  await writeFile(file, original + '\n', { flag: 'wx' })
  const command = 'cat -- check.txt'
  const turn = await chat.send(runOnly(command)[0], { trackTools: true })
  const approval = await chat.approval(turn, { command })
  if (approval) await approval.allow()
  await chat.end(turn, 'completed')
  await chat.stop()

  const tracking = chat.records(turn, 'tool_tracking')
  expect(
    tracking.length === 1 && tracking[0]?.body.mode === 'enabled',
    'tool history is enabled and complete',
  )
  const calls = chat.records(turn, 'tool_call')
  expect(calls.length === 1, 'the command has exactly one durable row')
  const first = calls[0]!
  const updates = chat.records(turn, 'tool_update')
  expect(
    updates.every((r) => r.body.callKey === first.body.callKey && r.seq > first.seq),
    'updates belong to the original call',
  )
  const { summary, ref, callKey } = (updates.at(-1) ?? first).body
  expect(
    summary.status === 'succeeded' && summary.history === 'input_output',
    'the command succeeded and can be inspected',
  )
  expect(
    ref?.state === 'confirmed' &&
      ref.itemType === 'commandExecution' &&
      ref.threadId === chat.nativeSessionId &&
      ref.itemId &&
      ref.nativeTurnId,
    'the original thread and item are confirmed',
  )
  const scopes = chat.records(turn, 'tool_scope')
  const scope = scopes[0]?.body
  expect(
    scopes.length === 1 &&
      scope?.threadId === ref.threadId &&
      scope.scopeId === ref.scopeId &&
      scope.turnIds.length === 1 &&
      scope.turnIds[0] === ref.nativeTurnId,
    'the item belongs to the single confirmed native turn',
  )
  expect(
    !JSON.stringify([calls, updates, scopes]).includes(original),
    'the overview does not retain command output',
  )

  await rm(file)
  await writeFile(file, 'changed\n', { flag: 'wx' })
  const state = { cwd: dir, callKey, phase: 'history' as const, authorized: async () => true }
  const started = performance.now()
  const signal = AbortSignal.timeout(8000)
  const answer = await within(
    'the reader stops',
    SHORT_MS,
    driver.readToolDetail(ref, state, Date.now() + 8000, signal),
  )
  expect(!signal.aborted && answer.reason !== 'timeout', 'the history lookup finishes on time')
  const { detail } = answer
  expect(
    answer.ok && detail && !driver.checkToolDetail(ref, state),
    'the confirmed item is available',
  )
  expect(
    detail.source === 'history' && !detail.truncated && detail.exitCode === 0,
    'the saved command exited successfully',
  )
  const [input, output] = detail.blocks
  expect(
    input?.kind === 'command' &&
      input.state === 'present' &&
      input.text &&
      sameCommand(input.text, command),
    'the original command is preserved',
  )
  expect(
    detail.blocks.length === 2 &&
      output?.kind === 'output' &&
      output.state === 'present' &&
      (output.text === original || output.text === original + '\n'),
    'the original command output is preserved',
  )
  expect(chat.sent.length === 1, 'reading history does not send another message')
  bench.note('1 call, history read in ' + Math.round(performance.now() - started) + ' ms')
}

async function idleAndResume(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench, { idleMs: 1000 })
  await complete(chat, 'Remember this word: kumquat. Answer with the single word: ok')
  const before = JSON.stringify(chat.options)
  await bench.until('an idle session closes its processes', SHORT_MS, () =>
    noProcess(bench.processes()),
  )
  // 不带选项：看 agent 自己记得什么
  chat.chosen = {}
  const turnId = await complete(chat, 'Which word did I ask you to remember? Answer with it only.')
  const answer = chat.records(turnId, 'agent_message').map((record) => record.body.text)
  expect(/kumquat/i.test(answer.join(' ')), 'a reopened session remembers the conversation')
  expect(JSON.stringify(chat.options) === before, 'a reopened session has the same options')
}

async function killedAdapter(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const turnId = await startLongCommand(bench, chat)
  const [adapter] = bench.processes().filter((p) => p.parent === process.pid)
  expect(adapter, 'the adapter is running')
  expect(bench.kill(adapter), 'the adapter belongs to the check and can be killed')
  await within('the turn ends soon after a kill', SHORT_MS, chat.end(turnId, 'interrupted'))
  expect(chat.leftAtEnd.get(turnId)?.length === 0, 'no process is left when the end is recorded')
  expect(
    chat.records(turnId, 'notice').some(({ body }) => body.code === 'adapter_exited'),
    'a notice tells why',
  )

  const { messages } = await replay(bench, chat.nativeSessionId)
  const replayed = new Map(messages)
  for (const { nativeId, body } of chat.records(turnId, 'agent_message')) {
    expect(
      replayed.get(nativeId)?.startsWith(body.text),
      'the replay has the messages from before the kill, with the same ids',
    )
  }
  await complete(chat, 'Do not run anything. Answer with the single word: ok')
}

async function killedCli(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  // 在沙箱外面，由一个 shell 带着，和真实的构建一样：CLI 没了它还在，结束适配器也够不着
  const command = `touch running.txt && ${LONG_COMMAND} && echo done`
  const { turnId, approval } = await askForCommand(chat, command)
  await approval.allow()
  const running = await bench.until('the command runs below a shell', SHORT_MS, () => {
    const all = bench.processes()
    const child = all.find((p) => p.command === LONG_COMMAND)
    const shell = all.find((p) => p.pid === child?.parent && p.command.includes('echo done'))
    return child && shell && [shell, child]
  })
  // 取选项的那个适配器也收拾完，剩下的才是这个会话的
  await bench.driver.close()
  const [adapter] = bench.processes().filter((p) => p.parent === process.pid)
  const [cli, ...more] = bench
    .processes()
    .filter((p) => p.parent === adapter?.pid && p.command.includes(CLI[bench.agent]))
  expect(cli && more.length === 0, 'one CLI is running below the adapter')
  expect(bench.kill(cli), 'the CLI belongs to the check and can be killed')
  await within('the turn ends soon after a kill', SHORT_MS, chat.end(turnId, 'interrupted'))
  const left = [...stillRunning(running), ...(chat.leftAtEnd.get(turnId) ?? [])]
  expect(noProcess(left), 'no process is left when the end is recorded')
  const [notice] = chat.records(turnId, 'notice')
  expect(
    notice?.body.message === 'agent CLI exited (signal SIGKILL)',
    'the notice tells why, in our own words',
  )
  await complete(chat, 'Do not run anything. Answer with the single word: ok')
}

async function killedEdge(bench: Bench): Promise<void> {
  const program = await startProgram(bench)
  let chat: Chat
  try {
    chat = await bench.chat({ manager: program.manager })
  } catch (error) {
    // 会话还没交给 bench 管。即使退出异常，也保留建会话时的报错。
    await program.stop().catch(() => {})
    throw error
  }
  chat.chosen = await careful(bench)
  const turnId = await startLongCommand(bench, chat)
  const { text } = chat.sent.at(-1)!
  const said = () =>
    chat.records(turnId, 'agent_message').map((r): Said => [r.nativeId, r.body.text])
  const before = said()
  expect(program.isMarked(SESSION), 'the running turn has a mark')

  const startedAt = performance.now()
  await program.restart()
  // 上一个适配器可能还占着会话，恢复最多等它 15 秒
  await within('the turn ends soon after a restart', 40_000, chat.end(turnId, 'interrupted'))
  bench.note(`recovered in ${((performance.now() - startedAt) / 1000).toFixed(1)} s`)
  expect(chat.records(turnId, 'notice').length === 0, 'the session could be read again')
  expect(
    JSON.stringify(said().slice(0, before.length)) === JSON.stringify(before),
    'what was said before the kill is kept as it was',
  )
  await bench.until('the mark is cleared', SHORT_MS, () => !program.isMarked(SESSION) || undefined)
  await complete(chat, 'Do not run anything. Answer with the single word: ok')
  await chat.stop()
  expect(noProcess(bench.processes()), 'no process is left after stopping')

  // 要是标记里一句都没来得及记下，从重放里找回来的也是一样的。第一条只记了一半，就接着往后记
  const again = join(dirname(bench.dir), 'again')
  const promptHash = hashPrompt(text)
  const turn = { turnId, cwd: bench.dir, nativeSessionId: chat.nativeSessionId, promptHash }
  const original = whole(said())
  const check = (messages: Said[]) =>
    expect(JSON.stringify(whole(messages)) === JSON.stringify(original), SAME)
  check(await recovered(bench, join(again, 'none'), turn))
  const [first] = original
  if (!first) return bench.note('nothing was said, so no message was split')
  const [base, textOfFirst] = first
  const letters = [...textOfFirst]
  const at = letters.length >> 1
  const half: Said = [segmentId(base, 1), letters.slice(0, at).join('')]
  if (!half[1].trim() || !letters.slice(at).join('').trim())
    return bench.note('the first message was too short to split')
  const rest = await recovered(bench, join(again, 'half'), turn, half)
  check(rest)
  // CLI 重放时可以合并或拆开原文。第一段须原样补发，余文用新的编号。
  const pieces = rest.filter(([id]) => parseSegmentId(id).base === base)
  expect(
    pieces.length > 1 &&
      pieces[0]![0] === half[0] &&
      pieces[0]![1] === half[1] &&
      new Set(pieces.map(([id]) => id)).size === pieces.length,
    'the rest of a split message has a separate id',
  )
}

type Said = [nativeId: string, text: string]
const SAME = 'the replay has the same messages of this turn, and only them'

/** 各条消息的整条文字，不管分成了几段 */
function whole(said: Said[]): Said[] {
  const texts = new Map<string, string>()
  for (const [nativeId, text] of said) {
    const { base } = parseSegmentId(nativeId)
    texts.set(base, (texts.get(base) ?? '') + text)
  }
  return [...texts]
}

/** 只凭标记恢复这个回合，返回补记的消息。`marked` 是标记里已经有的一条 */
async function recovered(
  bench: Bench,
  dir: string,
  turn: Pick<TurnMark, 'turnId' | 'cwd' | 'nativeSessionId' | 'promptHash'>,
  marked?: Said,
): Promise<Said[]> {
  const runningTurns = await openRunningTurns(join(dir, 'turns'))
  const spool = await openSpool(join(dir, 'spool'))
  await runningTurns.mark(SESSION, { ...turn, agent: bench.agent, options: {}, lastSeq: 0 })
  if (marked) await runningTurns.addNativeId(SESSION, ...marked)
  await recover({
    drivers: { [bench.agent]: bench.driver },
    runningTurns,
    spool,
    commands: await openCommandStore(join(dir, 'commands')),
    checkDir: (path) => Promise.resolve({ resolvedPath: path }),
    clock: systemClock,
    log: { info() {}, warn() {}, error() {} },
  })
  return spool
    .pending(SESSION)
    .flatMap((r): Said[] => (r.kind === 'agent_message' ? [[r.nativeId, r.body.text]] : []))
}

async function inUse(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  await complete(chat, 'Answer with the single word: ok')
  const input = { cwd: bench.dir, nativeSessionId: chat.nativeSessionId }
  const refused = await bench.driver.open(input).then(() => 'opened', codeOf)
  expect(refused === 'session_in_use', `a second client is refused as in use, not ${refused}`)
  await chat.stop()
  const session = await bench.driver.open(input)
  await session.close()
}

export const checks: Check[] = [
  { name: 'detect', run: detect },
  { name: 'list-options', run: listOptions },
  { name: 'blocked-commands', run: blockedCommands },
  { name: 'command-approval', run: commandApproval },
  { name: 'file-approval', run: fileApproval },
  { name: 'reject', run: rejection },
  { name: 'cancel-while-asking', run: cancelWhileAsking },
  { name: 'cancel-while-running', run: cancelWhileRunning },
  { name: 'change-options', run: changeOptions },
  { name: 'replay', run: replayedHistory },
  { name: 'idle-and-resume', run: idleAndResume },
  { name: 'killed-adapter', run: killedAdapter },
  { name: 'killed-cli', run: killedCli },
  { name: 'killed-edge', run: killedEdge },
  { name: 'in-use', run: inUse },
  { name: 'tool-history', run: toolHistory },
]
