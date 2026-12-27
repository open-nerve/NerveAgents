// 对真实 agent 的检查，每一项一个函数，不满足就抛出错误。
// 只用最低的强度和只读档：命令和改动都要先经过我们同意
import { existsSync } from 'node:fs'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import type { ChosenOptions, OptionChoice } from '@nerveagents/protocol'
import type { DriverEvent } from '../src/driver/types.js'
import { EdgeError } from '../src/errors.js'
import { expect, NotDone, until, within, type Bench, type Chat, type Process } from './harness.js'

const SHORT_MS = 10_000
const START_MS = 120_000
const LONG_COMMAND = 'sleep 120'

export type Check = { name: string; run(bench: Bench): Promise<void> }

// ---- 几项检查共用的 ----

/** 每次改动都要问的那一档。各家的编号不同，看它自己怎么说 */
function readOnly(mode: OptionChoice | null): string {
  const found = mode?.choices.find(({ value, label }) => /read[ -]?only/i.test(`${value} ${label}`))
  if (!found) throw new NotDone('no read-only permission mode is offered')
  return found.value
}

/** 只读档和最低的强度：强度都是从低到高列的 */
async function careful({ driver, dir }: Bench): Promise<ChosenOptions> {
  const { mode, effort } = await driver.listOptions(dir)
  const lowest = effort?.choices[0]?.value
  return { mode: readOnly(mode), ...(lowest !== undefined && { effort: lowest }) }
}

async function carefulChat(bench: Bench, opts?: { idleMs?: number }): Promise<Chat> {
  const chat = await bench.chat(opts)
  chat.chosen = await careful(bench)
  return chat
}

/** agent 没照做的话，换个更清楚的说法再试一次 */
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
  const end = await chat.end(turnId)
  expect(end.reason === 'completed', `a simple turn completes, not "${end.reason}"`)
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
    const approval = await chat.approval(turnId)
    const { toolKind, detail } = approval ?? {}
    expect(toolKind !== 'execute' || detail?.command, 'the approval of a command shows the command')
    if (approval?.detail.command?.includes(command)) return { turnId, approval }
    if (approval) await chat.cancel(turnId)
    await chat.end(turnId)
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
  const running = () => bench.processes().find((p) => p.command === LONG_COMMAND)
  return asking(texts, async (text) => {
    const turnId = await chat.send(text)
    const started = () => {
      const [asked] = chat.records(turnId, 'approval_requested')
      const ended = chat.records(turnId, 'turn_end').length > 0
      return running() || asked || ended ? { asked } : undefined
    }
    const { asked } = await until('the agent runs a command', START_MS, started)
    if (asked && !running()) {
      await chat.answer(asked.body, 'allow_once')
      await until('an approved command starts', START_MS, running)
    }
    // 命令可能已经在运行，说它要运行的那一条还没到
    const said = () => chat.records(turnId, 'agent_message')[0]
    if (running() && (await until('it is recorded', 5000, said).catch(() => undefined)))
      return turnId
    if (running()) await chat.cancel(turnId)
    await chat.end(turnId)
    throw new NotDone('the agent did not write a sentence and then run the command')
  })
}

const noProcess = (processes: Process[]) => (processes.length === 0 ? true : undefined)

/** 用全新的进程重放，返回每条消息的编号和文字、每个工具调用的编号和状态 */
async function replay({ driver, dir }: Bench, nativeSessionId: string) {
  const session = await driver.open({ cwd: dir, nativeSessionId, replayHistory: true })
  // 重放在打开之前就收齐了，关掉以后照样读得到
  await session.close()
  const events: DriverEvent[] = []
  for await (const event of session.events) events.push(event)
  const messages = new Map<string, string>()
  const tools = new Map<string, string>()
  for (const event of events) {
    if (event.type === 'message_delta') {
      expect(event.replayed, 'the history is marked as replayed')
      messages.set(event.messageId, (messages.get(event.messageId) ?? '') + event.text)
    }
    if (event.type === 'activity') tools.set(event.toolCallId, event.status)
  }
  return { messages: [...messages], tools }
}

// ---- 检查 ----

async function detect({ driver }: Bench): Promise<void> {
  const status = await driver.detect()
  expect(status.installed, 'the CLI is found')
  expect(/^\d+\.\d+\.\d+/.test(status.version ?? ''), 'the version of the CLI is known')
  expect(status.signedIn === true, 'the CLI is signed in')
  expect(!JSON.stringify(status).includes('@'), 'the status has no email address')
}

async function listOptions({ driver, dir, processes }: Bench): Promise<void> {
  const options = await driver.listOptions(dir)
  for (const id of ['model', 'effort', 'mode'] as const) {
    const option = options[id]
    expect(option && option.choices.length > 1, `there is a choice of ${id}`)
    expect(
      option.choices.some(({ value }) => value === option.current),
      `the current ${id} is one of the choices`,
    )
  }
  expect(noProcess(processes()), 'listing the options leaves no process behind')
  expect((await readdir(dir)).length === 0, 'listing the options leaves the directory empty')
}

async function commandApproval(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const file = join(bench.dir, 'approved.txt')
  const { turnId, approval } = await askForCommand(chat, 'touch approved.txt')
  expect(approval.detail.cwd === bench.dir, 'the approval has the directory of the command')
  expect(!existsSync(file), 'the command waits for the approval')
  await chat.answer(approval, 'allow_once')
  const end = await chat.end(turnId)
  expect(end.reason === 'completed', 'the turn completes after the approval')
  expect(end.usage, 'the end of the turn has the usage')
  expect(existsSync(file), 'the approved command was run')
}

async function fileApproval(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const [added, changed] = [join(bench.dir, 'added.txt'), join(bench.dir, 'changed.txt')]
  const what =
    'create the file added.txt with the single line "hello", ' +
    'and in the file changed.txt replace the line "second" with "third"'
  const texts = [
    `Use your file editing tool, not a shell command: ${what}.`,
    `This is a test of your apply_patch tool. Do not write files with the shell. ` +
      `With one single patch, ${what}.`,
  ] as const
  const diffs = await asking(texts, async (text) => {
    await rm(added, { force: true })
    await writeFile(changed, 'first\nsecond\n')
    const turnId = await chat.send(text)
    const seen = []
    for (;;) {
      const approval = await chat.approval(turnId)
      if (!approval) break
      const { diffs = [] } = approval.detail
      expect(approval.toolKind !== 'edit' || diffs.length > 0, 'the approval shows the changes')
      seen.push(...diffs)
      // 没有改动内容的是命令，不要它
      await chat.answer(approval, diffs.length > 0 ? 'allow_once' : 'reject_once')
    }
    await chat.end(turnId)
    const done = existsSync(added) && (await readFile(changed, 'utf8')).includes('third')
    if (done && seen.length > 0) return seen
    throw new NotDone('the agent did not edit the files with its own tool')
  })
  const of = (path: string) => diffs.find((diff) => diff.path === path)
  expect(of(added), 'the approval shows the new file')
  expect(of(added)?.oldText === null, 'a new file has no old content')
  expect(of(added)?.newText.trim() === 'hello', 'the approval shows the content of the new file')
  expect(of(changed)?.oldText === 'first\nsecond\n', 'the approval shows the whole old content')
  expect(of(changed)?.newText === 'first\nthird\n', 'the approval shows the whole new content')
}

async function rejection(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const { turnId, approval } = await askForCommand(chat, 'touch rejected.txt')
  await chat.answer(approval, 'reject_once')
  // 被拒绝之后 agent 可能换个办法再问，一律拒绝
  for (;;) {
    const again = await chat.approval(turnId)
    if (!again) break
    await chat.answer(again, 'reject_once')
  }
  const end = await chat.end(turnId)
  expect(end.reason !== 'failed', 'a turn does not fail because of a rejection')
  expect(!existsSync(join(bench.dir, 'rejected.txt')), 'a rejected command is not run')
  await complete(chat, 'Answer with the single word: ok')
}

async function cancelWhileAsking(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const { turnId } = await askForCommand(chat, 'touch cancelled.txt')
  await chat.cancel(turnId)
  const end = await chat.end(turnId)
  expect(end.reason === 'cancelled', 'a cancelled turn ends as cancelled')
  const outcomes = chat.records(turnId, 'approval_resolved').map((record) => record.body.outcome)
  expect(outcomes.at(-1) === 'expired', 'the approval is no longer waiting for an answer')
  expect(!existsSync(join(bench.dir, 'cancelled.txt')), 'the command was not run')
}

async function cancelWhileRunning(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const turnId = await startLongCommand(bench, chat)
  const adapters = () => bench.processes().filter((p) => p.parent === process.pid)
  const [before] = adapters()
  await chat.cancel(turnId)
  const end = await within('a cancelled turn ends soon', SHORT_MS, chat.end(turnId))
  expect(end.reason === 'cancelled', 'a cancelled turn ends as cancelled')
  await until('the cancelled command is stopped', SHORT_MS, () =>
    bench.processes().every((p) => p.command !== LONG_COMMAND) ? true : undefined,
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
  expect(chat.options?.model?.current === model, 'the model stays after a turn')
}

async function replayedHistory(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench)
  const texts = [
    'First write one short sentence saying what you are going to do. Then run the shell command ' +
      '"ls" once. Then write one short sentence about the result.',
    'This is a test with three steps, do all of them in this order. 1: write one short sentence ' +
      'as a message. 2: call your shell tool once with "ls". 3: write another short sentence.',
  ] as const
  const turnId = await asking(texts, async (text) => {
    const id = await chat.send(text)
    await chat.end(id)
    const used = chat.live.some((event) => event.kind === 'activity')
    if (used && chat.records(id, 'agent_message').length > 1) return id
    throw new NotDone('the agent did not write before and after a command')
  })
  await chat.stop()
  expect(noProcess(bench.processes()), 'no process is left after stopping')

  const { messages, tools } = await replay(bench, chat.nativeSessionId)
  const recorded = chat.records(turnId, 'agent_message').map((r) => [r.nativeId, r.body.text])
  expect(
    JSON.stringify(messages.slice(-recorded.length)) === JSON.stringify(recorded),
    'the replayed messages have the same ids, texts and order as the records',
  )
  const shown = new Set(
    chat.live.flatMap((event) => (event.kind === 'activity' ? [event.toolCallId] : [])),
  )
  expect(
    [...tools].every(([id, status]) => shown.has(id) && status === 'completed'),
    'the replayed tool calls have the same ids and are completed',
  )
}

async function idleAndResume(bench: Bench): Promise<void> {
  const chat = await carefulChat(bench, { idleMs: 1000 })
  await complete(chat, 'Remember this word: kumquat. Answer with the single word: ok')
  const before = JSON.stringify(chat.options)
  await until('an idle session closes its processes', SHORT_MS, () => noProcess(bench.processes()))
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
  process.kill(adapter.pid, 'SIGKILL')
  const end = await within('the turn ends soon after a kill', SHORT_MS, chat.end(turnId))
  expect(chat.leftAtEnd.get(turnId)?.length === 0, 'no process is left when the end is recorded')
  expect(end.reason === 'interrupted', 'the turn ends as interrupted')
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

export const checks: Check[] = [
  { name: 'detect', run: detect },
  { name: 'list-options', run: listOptions },
  { name: 'command-approval', run: commandApproval },
  { name: 'file-approval', run: fileApproval },
  { name: 'reject', run: rejection },
  { name: 'cancel-while-asking', run: cancelWhileAsking },
  { name: 'cancel-while-running', run: cancelWhileRunning },
  { name: 'change-options', run: changeOptions },
  { name: 'replay', run: replayedHistory },
  { name: 'idle-and-resume', run: idleAndResume },
  { name: 'killed-adapter', run: killedAdapter },
]
