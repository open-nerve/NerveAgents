// 一项检查要用的东西：真的存储和会话管理，记下它们交出来的一切，看得到它们起的进程。
// 只经过我们自己的接口，不认识 ACP。报错用我们自己的话，不带 agent 说的内容
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { clearTimeout, setTimeout } from 'node:timers'
import { setTimeout as sleep } from 'node:timers/promises'
import type {
  AgentKind,
  ApprovalDetail,
  ApprovalOption,
  ChosenOptions,
  DurableRecord,
  LiveEvent,
  OptionId,
  SessionOptions,
  TurnEndBody,
} from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { systemClock } from '../src/clock.js'
import type { AgentDriver, DriverSession } from '../src/driver/types.js'
import { codeOf } from '../src/errors.js'
import { createSessionManager, type SessionManagerDeps } from '../src/session/session-manager.js'
import { openRunningTurns } from '../src/store/running-turns.js'
import { openSpool } from '../src/store/spool.js'
import type { Manager } from './program.js'

const TURN_MS = 180_000
export const SESSION = 'conformance'
const POLL_MS = 20
const CHECK_ENV = 'NERVEAGENTS_CONFORMANCE'

/** 我们的程序或者 agent 的行为和期望的不一样 */
export class Unexpected extends Error {}
/** agent 没有做我们请它做的事，所以什么也没检查到 */
export class NotDone extends Error {}
/** 回合失败了：额度、服务，或者我们的驱动。换个说法再试没有用 */
export class TurnFailed extends Error {}
/** 没有每次改动都要问的那一档，不能往下做 */
export class ModeNotFound extends Error {}

export function expect(condition: unknown, expectation: string): asserts condition {
  if (!condition) throw new Unexpected(expectation)
}

export type RecordOf<K extends DurableRecord['kind']> = Extract<DurableRecord, { kind: K }>
export type Process = { pid: number; parent: number; start: string; command: string }

/** 检查请 agent 做的事：执行这条命令，或者改自己目录里的文件 */
export type Asked = { command: string } | { edits: true }

/** 看过了、就是检查要的那件事的审批。别的审批到不了检查手里 */
export type Approval = {
  readonly detail: ApprovalDetail
  allow(): Promise<void>
  reject(): Promise<void>
}

/** 一项检查拿到的东西。用完由 `close` 收拾 */
export interface Bench {
  readonly agent: AgentKind
  /** 这一项被叫停之后，它的每个操作都抛出错误 */
  readonly driver: AgentDriver
  /** agent 干活的目录，一开始是空的 */
  readonly dir: string
  /** 跨进程检查可以指定独立打包的程序和整套代理配置。 */
  readonly program?: { cli: string; codex: { cliPath: string; adapterCommand: string[] } }
  /** `driver` 换掉这一个会话用的驱动，`manager` 换掉整个会话管理 */
  chat(opts?: {
    idleMs?: number
    driver?: AgentDriver
    manager?: (deps: SessionManagerDeps) => Manager
  }): Promise<Chat>
  /** 还活着的候选进程。只看目录不能确定归属。 */
  processes(): Process[]
  /** 再认一次，确认是本项启动的同一个进程才发 SIGKILL。 */
  kill(target: Process): boolean
  /** 等到 `read` 有结果 */
  until<T>(expectation: string, limitMs: number, read: () => T | undefined): Promise<T>
  /** 写在这一项结果后面的话 */
  note(text: string): void
}

async function until<T>(
  signal: AbortSignal,
  expectation: string,
  limitMs: number,
  read: () => T | undefined,
): Promise<T> {
  const deadline = performance.now() + limitMs
  for (;;) {
    signal.throwIfAborted()
    const found = read()
    if (found !== undefined) return found
    if (performance.now() > deadline) throw new Unexpected(`${expectation} (${limitMs / 1000} s)`)
    await sleep(POLL_MS)
  }
}

/** 等 `work`，太久就放弃 */
export async function within<T>(
  expectation: string,
  limitMs: number,
  work: Promise<T>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    const give = () => reject(new Unexpected(`${expectation} (${limitMs / 1000} s)`))
    timer = setTimeout(give, limitMs)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

/** 等 `work`，`signal` 中止之后只再给它一点时间自己停下 */
export async function settled(
  work: Promise<void>,
  signal: AbortSignal,
  graceMs: number,
): Promise<void> {
  const aborted = new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve())
  })
  await Promise.race([work, aborted])
  await within('a stopped check ends', graceMs, work)
  // 中止后的宽限只留给清理。检查主动收尾并正常返回，也已经超时或被打断。
  signal.throwIfAborted()
}

// 进程名里可能带括号和空格。去掉前两项后，第 20 项是启动时刻。
function identity(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const start = fields[19]
    if (fields[0] === 'Z' || fields[0] === 'X' || !start) return
    return { pid, parent: Number(fields[1]), start }
  } catch {
    return undefined
  }
}

/** 其中还活着的，也包括已经脱离了我们的 */
export function stillRunning(processes: Process[]): Process[] {
  return processes.filter(({ pid, start }) => identity(pid)?.start === start)
}

/** 我们的子孙，加上在 `root` 里运行的：命令可能已经脱离了起它的进程 */
export function processesOf(root: string): Process[] {
  const all = readdirSync('/proc').flatMap((name) =>
    /^\d+$/.test(name) ? (identity(Number(name)) ?? []) : [],
  )
  const ours = new Set([process.pid])
  // 子进程的编号不一定比父进程大，所以找到没有新的为止
  for (let before = 0; before !== ours.size;) {
    before = ours.size
    for (const { pid, parent } of all) if (ours.has(parent)) ours.add(pid)
  }
  ours.delete(process.pid)
  return all.flatMap(({ pid, parent, start }) => {
    try {
      const inside = () => readlinkSync(`/proc/${pid}/cwd`).startsWith(`${root}/`)
      if (!ours.has(pid) && !inside()) return []
      const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim()
      return [{ pid, parent, start, command }]
    } catch {
      // 不是我们的进程看不到目录，或者刚好没了
      return []
    }
  })
}

/** `path` 真正所在的地方在 `dir` 里面。`dir` 自己要是没有链接的完整路径 */
function isInside(dir: string, path: string): boolean {
  try {
    // 还没有的文件，看离它最近的、已有的上一级。指向空处的链接是已有的，下面会报错
    let existing = path
    while (!lstatSync(existing, { throwIfNoEntry: false })) {
      if (basename(existing) === '..') return false
      existing = dirname(existing)
    }
    return `${realpathSync.native(existing)}/`.startsWith(`${dir}/`)
  } catch {
    return false
  }
}

/** Codex 把命令包在用户的 shell 里：/bin/bash -lc 'touch a.txt'。别的包法都不认 */
const IN_SHELL = /^(?:\/usr)?\/bin\/(?:bash|zsh|sh) -l?c '([^']*)'$/

export function sameCommand(command: string, asked: string): boolean {
  return (IN_SHELL.exec(command)?.[1] ?? command) === asked
}

/**
 * 这个审批为什么不能同意；没有问题返回 undefined。命令差一个字、多带一处改动、改到外面都不行，
 * 附带了网站、额外权限、别的路径或者以后才有的东西也不行，删除文件也不行：没有哪一项检查要它们
 */
function objection(
  { toolKind, detail }: RecordOf<'approval_requested'>['body'],
  asked: Asked,
  dir: string,
): NotDone | Unexpected | undefined {
  const { command, cwd, diffs = [], truncated, ...more } = detail
  const extra = Object.keys(more).join(', ')
  if (truncated) return new NotDone('the approval does not show everything')
  if ('command' in asked) {
    if (toolKind === 'execute' && command === undefined)
      return new Unexpected('the approval of a command shows the command')
    if (command === undefined || !sameCommand(command, asked.command))
      return new NotDone('the agent asked for something other than the command')
    if (diffs.length > 0) return new NotDone('the agent asked for changes along with the command')
    if (extra) return new NotDone(`the approval of the command also has ${extra}`)
    // 命令对了，其余的缺了或者不对就是我们的驱动的事
    if (toolKind !== 'execute') return new Unexpected('a command is of the kind "execute"')
    if (cwd === undefined) return new Unexpected('the approval has the directory of the command')
    if (cwd !== dir) return new NotDone('the command would run in another directory')
    return undefined
  }
  if (toolKind === 'edit' && diffs.length === 0)
    return new Unexpected('the approval of an edit shows the changes')
  if (diffs.length === 0 || command !== undefined)
    return new NotDone('the agent asked for something other than an edit')
  if (extra) return new NotDone(`the approval of the edit also has ${extra}`)
  if (diffs.some(({ deleted }) => deleted)) return new NotDone('the agent asked to delete a file')
  if (toolKind !== 'edit') return new Unexpected('a change of files is of the kind "edit"')
  // `..` 前面有链接的话，两种读法不是同一个地方，都要在里面
  const inside = ({ path }: { path: string }) =>
    isAbsolute(path) && isInside(dir, path) && isInside(dir, resolve(path))
  if (!diffs.every(inside)) return new NotDone('the agent asked for a change outside its directory')
  return undefined
}

/** 一个会话，和它的会话管理交出来的一切 */
export interface Chat {
  /** 之后每条消息都带上的选项 */
  chosen: ChosenOptions
  /** 最近一次报上来的整套选项 */
  readonly options: SessionOptions | undefined
  readonly nativeSessionId: string
  readonly live: readonly { turnId: string; event: LiveEvent }[]
  /** 交给 agent 的每条消息，和写进回合标记的哈希 */
  readonly sent: readonly { text: string; promptHash: string }[]
  /** 写下回合结尾的那一刻还在的进程，按回合编号 */
  readonly leftAtEnd: ReadonlyMap<string, Process[]>
  /** 发一条消息，交给 agent 之后返回回合编号 */
  send(text: string, options?: { trackTools: true }): Promise<string>
  cancel(turnId: string): Promise<void>
  setOption(option: OptionId, value: string): Promise<SessionOptions>
  records<K extends DurableRecord['kind']>(turnId: string, kind: K): RecordOf<K>[]
  /**
   * 等下一个审批。不是 `asked` 的马上拒绝，等回合结束后抛出错误，所以只有要的东西才同意得了。
   * 回合先结束了，或者 `instead` 先成立了，返回 undefined
   */
  approval(turnId: string, asked: Asked, instead?: () => boolean): Promise<Approval | undefined>
  /**
   * 等回合按 `reasons` 之一结束，并检查它留下的记录和实时内容是完整、一致的。
   * 到这时还来的审批都不是检查要的，马上拒绝，抛出 `NotDone`
   */
  end(turnId: string, ...reasons: TurnEndBody['reason'][]): Promise<TurnEndBody>
  /** 关掉会话管理，和程序退出时一样 */
  stop(): Promise<void>
}

/** 按 offset 把实时片段盖在一起，和网页的做法一样 */
function textsOf(live: Chat['live']): Map<string, string> {
  const texts = new Map<string, string>()
  for (const { event } of live) {
    if (event.kind !== 'message_delta') continue
    const before = texts.get(event.messageId) ?? ''
    texts.set(event.messageId, before.slice(0, event.offset) + event.text)
  }
  return texts
}

async function startChat(
  bench: Pick<Bench, 'agent' | 'driver' | 'dir' | 'processes' | 'until'>,
  signal: AbortSignal,
  stateDir: string,
  idleMs: number,
  create: (deps: SessionManagerDeps) => Manager,
): Promise<Chat> {
  const spool = await openSpool(join(stateDir, 'spool'))
  const marks = await openRunningTurns(join(stateDir, 'running'))
  const live: { turnId: string; event: LiveEvent }[] = []
  const sent: { text: string; promptHash: string }[] = []
  let marked = ''
  const leftAtEnd = new Map<string, Process[]>()
  /** 交给检查或者拒绝过的审批 */
  const seen = new Set<string>()
  /** 回答过的审批，和选的选项 */
  const answers = new Map<string, string>()
  const cancelled = new Set<string>()
  let options: SessionOptions | undefined
  let nativeSessionId: string | null = null
  let turns = 0
  let invalid = 0
  // 交出去的都要合协议。这里不能抛出错误，先记下来
  const check = (message: unknown) => {
    try {
      parseEdgeToCenter(JSON.stringify(message))
    } catch {
      invalid++
    }
  }
  const manager = create({
    drivers: { [bench.agent]: bench.driver },
    checkDir: (path) => Promise.resolve({ resolvedPath: path }),
    records: {
      append(sessionId, record, lastSeq) {
        if (record.kind === 'turn_end') leftAtEnd.set(record.turnId, bench.processes())
        return spool.append(sessionId, record, lastSeq)
      },
    },
    runningTurns: {
      ...marks,
      mark(sessionId, turn) {
        marked = turn.promptHash
        return marks.mark(sessionId, turn)
      },
    },
    live: {
      emit(sessionId, turnId, event) {
        check({ type: 'live', sessionId, turnId, event })
        live.push({ turnId, event })
      },
    },
    info: {
      emit(sessionId, info) {
        check({ type: 'session_info', sessionId, ...info })
        options = info.options ?? options
      },
    },
    clock: systemClock,
    idleMs,
    log: { info() {}, warn() {}, error() {} },
  })
  manager.setWatching(SESSION, true)

  const all = (turnId: string) => spool.pending(SESSION).filter((r) => r.turnId === turnId)
  const records = <K extends DurableRecord['kind']>(turnId: string, kind: K) =>
    all(turnId).filter((record): record is RecordOf<K> => record.kind === kind)
  const params = () => ({ sessionId: SESSION, agent: bench.agent, cwd: bench.dir })

  type Request = RecordOf<'approval_requested'>['body']

  /** 等下一个审批，每个只返回一次；没有等到就返回 undefined。取消了的回合里，审批自己会失效 */
  const nextRequest = async (turnId: string, instead = () => false) => {
    const next = () => {
      const settled = records(turnId, 'approval_resolved').map((record) => record.body.approvalId)
      const request = records(turnId, 'approval_requested')
        .map((record) => record.body)
        .find(({ approvalId }) => !seen.has(approvalId) && !settled.includes(approvalId))
      if (request && !cancelled.has(turnId)) return { request }
      return instead() || records(turnId, 'turn_end').length > 0 ? {} : undefined
    }
    const found: { request?: Request } = await bench.until(
      'the turn ends or asks for approval',
      TURN_MS,
      next,
    )
    if (found.request) seen.add(found.request.approvalId)
    return found.request
  }

  const answer = async (
    { approvalId, options: offered }: Request,
    kind: ApprovalOption['kind'],
  ) => {
    signal.throwIfAborted()
    // 这里绕过了真正的中心。和网页一样，选项重号时整张审批都不能答，连拒绝也不行。
    expect(
      new Set(offered.map((o) => o.optionId)).size === offered.length,
      'an approval has distinct option ids',
    )
    const option = offered.find((o) => o.kind === kind)
    expect(option, `an approval offers ${kind}`)
    await manager.answerApproval(SESSION, approvalId, option.optionId)
    answers.set(approvalId, option.optionId)
  }

  /** 拒绝不能同意的，等回合结束，再说是为什么 */
  const turnDown = async (turnId: string, first: Request, why: Error): Promise<never> => {
    let request: Request | undefined = first
    while (request) {
      await answer(request, 'reject_once').catch((error: unknown) => {
        // 刚好失效了，没有东西可以拒绝
        if (codeOf(error) !== 'approval_not_pending') throw error
      })
      request = await nextRequest(turnId)
    }
    const { reason } = await finish(turnId)
    expect(reason !== 'interrupted', 'the adapter keeps running after a rejection')
    throw why
  }

  const finish = async (turnId: string): Promise<TurnEndBody> => {
    const ended = () => records(turnId, 'turn_end')[0]
    const end = await bench.until('the turn ends', TURN_MS, ended)
    await bench.until('the mark of a running turn is cleared', 5000, () =>
      marks.all().length === 0 ? true : undefined,
    )
    const kinds = all(turnId).map((record) => record.kind)
    expect(kinds.indexOf('turn_end') === kinds.length - 1, 'the end of a turn is its last record')
    const requests = records(turnId, 'approval_requested').map((record) => record.body.approvalId)
    const results = records(turnId, 'approval_resolved').map((record) => record.body)
    expect(
      `${requests.sort()}` === `${results.map(({ approvalId }) => approvalId).sort()}`,
      'every approval has exactly one result',
    )
    expect(
      results.every(({ approvalId, optionId }) => optionId === answers.get(approvalId)),
      'the result of an approval is the answer that was given',
    )
    const messages = records(turnId, 'agent_message')
    const texts = textsOf(live)
    expect(
      messages.every(({ nativeId, body }) => texts.get(nativeId) === body.text),
      'the live text of a message is the same as its record',
    )
    const natives = spool.pending(SESSION).flatMap((r) => ('nativeId' in r ? [r.nativeId] : []))
    expect(new Set(natives).size === natives.length, 'no two messages have the same id')
    expect(invalid === 0, 'everything handed to the center follows the protocol')
    if (end.body.reason === 'failed') throw new TurnFailed('the quota, the service, or our driver')
    return end.body
  }

  const chat: Chat = {
    chosen: {},
    live,
    sent,
    leftAtEnd,
    records,
    get options() {
      return options
    },
    get nativeSessionId() {
      expect(nativeSessionId !== null, 'the session has a native id')
      return nativeSessionId
    },
    async send(text, tracking) {
      signal.throwIfAborted()
      const turnId = `turn-${++turns}`
      const options = chat.chosen
      const p = { ...params(), turnId, text, nativeSessionId, options, lastSeq: 0 }
      const result = tracking
        ? await manager.prompt({ ...p, ...tracking }, undefined, randomUUID())
        : await manager.prompt(p)
      const opened = result.nativeSessionId
      expect(typeof opened === 'string' && opened.length > 0, 'the session has a native id')
      expect(
        nativeSessionId === null || opened === nativeSessionId,
        'a follow-up uses the same native session',
      )
      nativeSessionId = opened
      sent.push({ text, promptHash: marked })
      return turnId
    },
    async cancel(turnId) {
      cancelled.add(turnId)
      await manager.cancel(SESSION, turnId)
    },
    async setOption(option, value) {
      signal.throwIfAborted()
      const known = { nativeSessionId: chat.nativeSessionId, options: chat.chosen }
      return (await manager.setOption({ ...params(), ...known, option, value })).options
    },
    async approval(turnId, asked, instead) {
      const request = await nextRequest(turnId, instead)
      if (!request) return undefined
      const why = objection(request, asked, bench.dir)
      if (why) return turnDown(turnId, request, why)
      return {
        detail: request.detail,
        allow: () => answer(request, 'allow_once'),
        reject: () => answer(request, 'reject_once'),
      }
    },
    async end(turnId, ...reasons) {
      const request = await nextRequest(turnId)
      if (request) {
        const why = 'the agent asked for approval of something it was not asked to do'
        return turnDown(turnId, request, new NotDone(why))
      }
      const end = await finish(turnId)
      expect(reasons.includes(end.reason), `a turn is ${reasons.join(' or ')}, not ${end.reason}`)
      return end
    },
    stop: () => manager.stop(),
  }
  return chat
}

/** `root` 是这一项自己的目录，不能带链接。`signal` 中止就是叫停这一项，它的 `reason` 要是 EdgeError */
export async function createBench(input: {
  agent: AgentKind
  driver: AgentDriver
  root: string
  program?: Bench['program']
  signal: AbortSignal
  note(text: string): void
}): Promise<Bench & { close(): Promise<void> }> {
  const { agent, root, signal } = input
  const dir = join(root, 'work')
  await mkdir(dir, { recursive: true })
  const chats: Chat[] = []
  const sessions: DriverSession[] = []
  const either = (other?: AbortSignal) => (other ? AbortSignal.any([signal, other]) : signal)
  const driver: AgentDriver = {
    blockedCommands: input.driver.blockedCommands,
    ...(input.driver.toolReaders && {
      toolReaders: (status, other) => input.driver.toolReaders!(status, either(other)),
    }),
    ...(input.driver.readToolDetail && {
      readToolDetail: (ref, state, deadline, other) =>
        input.driver.readToolDetail!(ref, state, deadline, either(other)),
    }),
    ...(input.driver.checkToolDetail && {
      checkToolDetail: (ref, state) => input.driver.checkToolDetail!(ref, state),
    }),
    async detect() {
      signal.throwIfAborted()
      return input.driver.detect()
    },
    listOptions: (cwd, other) => input.driver.listOptions(cwd, either(other)),
    async open(options) {
      const session = await input.driver.open({ ...options, signal: either(options.signal) })
      sessions.push(session)
      return session
    },
    close: () => input.driver.close(),
  }
  const processes = () => processesOf(root)

  // 检查逐项执行。适配器和独立启动的边缘程序都把本项标记传给后代，脱离进程组也能认出。
  const previous = process.env[CHECK_ENV]
  const marker = randomUUID()
  process.env[CHECK_ENV] = marker
  function kill({ pid, start }: Process) {
    if (pid <= 1 || pid === process.pid || !start) return false
    try {
      const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
      if (!env.includes(`${CHECK_ENV}=${marker}`) || identity(pid)?.start !== start) return false
      return process.kill(pid, 'SIGKILL')
    } catch {
      return false
    }
  }
  const bench = {
    ...(input.program && { program: input.program }),
    agent,
    driver,
    dir,
    processes,
    kill,
    until: <T>(expectation: string, limitMs: number, read: () => T | undefined) =>
      until(signal, expectation, limitMs, read),
    note: (text: string) => input.note(text),
  }
  return {
    ...bench,
    async chat({ idleMs = 600_000, driver: other = driver, manager = createSessionManager } = {}) {
      const state = join(root, `state-${chats.length + 1}`)
      const chat = await startChat({ ...bench, driver: other }, signal, state, idleMs, manager)
      chats.push(chat)
      return chat
    },
    async close() {
      try {
        await Promise.all(chats.map((chat) => chat.stop()))
        await Promise.all(sessions.map((session) => session.close()))
        await driver.close()
      } finally {
        if (process.env[CHECK_ENV] === marker) {
          if (previous === undefined) delete process.env[CHECK_ENV]
          else process.env[CHECK_ENV] = previous
        }
      }
    },
  }
}
