// 一项检查要用的东西：真的存储和会话管理，记下它们交出来的一切，看得到它们起的进程。
// 只经过我们自己的接口，不认识 ACP。报错用我们自己的话，不带 agent 说的内容
import { mkdir } from 'node:fs/promises'
import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { clearTimeout, setTimeout } from 'node:timers'
import { setTimeout as sleep } from 'node:timers/promises'
import type {
  AgentKind,
  ChosenOptions,
  DurableRecord,
  LiveEvent,
  OptionId,
  SessionOptions,
} from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { systemClock } from '../src/clock.js'
import type { AgentDriver, DriverSession } from '../src/driver/types.js'
import { createSessionManager } from '../src/session/session-manager.js'
import { openRunningTurns } from '../src/store/running-turns.js'
import { openSpool } from '../src/store/spool.js'

const TURN_MS = 180_000
const SESSION = 'conformance'
const POLL_MS = 20

/** 我们的程序或者 agent 的行为和期望的不一样 */
export class Unexpected extends Error {}
/** agent 没有做我们请它做的事，所以什么也没检查到 */
export class NotDone extends Error {}

export function expect(condition: unknown, expectation: string): asserts condition {
  if (!condition) throw new Unexpected(expectation)
}

export type RecordOf<K extends DurableRecord['kind']> = Extract<DurableRecord, { kind: K }>
export type Approval = RecordOf<'approval_requested'>['body']
export type Process = { pid: number; parent: number; command: string }

/** 一项检查拿到的东西。用完由 `close` 收拾 */
export interface Bench {
  readonly agent: AgentKind
  readonly driver: AgentDriver
  /** agent 干活的目录，一开始是空的 */
  readonly dir: string
  chat(opts?: { idleMs?: number }): Promise<Chat>
  /** 这一刻被检查的程序起的、还活着的进程 */
  processes(): Process[]
}

/** 等到 `read` 有结果 */
export async function until<T>(
  expectation: string,
  limitMs: number,
  read: () => T | undefined,
): Promise<T> {
  const deadline = performance.now() + limitMs
  for (;;) {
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

/** 我们的子孙，加上在 `root` 里运行的：命令可能已经脱离了起它的进程 */
export function processesOf(root: string): Process[] {
  const all = readdirSync('/proc').flatMap((name) => {
    if (!/^\d+$/.test(name)) return []
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'latin1')
      const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return state === 'Z' ? [] : [{ pid: Number(name), parent: Number(parent) }]
    } catch {
      return []
    }
  })
  const ours = new Set([process.pid])
  // 子进程的编号不一定比父进程大，所以找到没有新的为止
  for (let before = 0; before !== ours.size;) {
    before = ours.size
    for (const { pid, parent } of all) if (ours.has(parent)) ours.add(pid)
  }
  ours.delete(process.pid)
  return all.flatMap(({ pid, parent }) => {
    try {
      const inside = () => readlinkSync(`/proc/${pid}/cwd`).startsWith(`${root}/`)
      if (!ours.has(pid) && !inside()) return []
      const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim()
      return [{ pid, parent, command }]
    } catch {
      // 不是我们的进程看不到目录，或者刚好没了
      return []
    }
  })
}

/** 一个会话，和它的会话管理交出来的一切 */
export interface Chat {
  /** 之后每条消息都带上的选项 */
  chosen: ChosenOptions
  /** 最近一次报上来的整套选项 */
  readonly options: SessionOptions | undefined
  readonly nativeSessionId: string
  readonly live: LiveEvent[]
  /** 写下回合结尾的那一刻还在的进程，按回合编号 */
  readonly leftAtEnd: ReadonlyMap<string, Process[]>
  /** 发一条消息，交给 agent 之后返回回合编号 */
  send(text: string): Promise<string>
  cancel(turnId: string): Promise<void>
  answer(approval: Approval, kind: 'allow_once' | 'reject_once'): Promise<void>
  setOption(option: OptionId, value: string): Promise<SessionOptions>
  records<K extends DurableRecord['kind']>(turnId: string, kind: K): RecordOf<K>[]
  /** 等下一个还没回答的审批；回合先结束了就返回 undefined */
  approval(turnId: string): Promise<Approval | undefined>
  /** 等回合结束，并检查它留下的记录和实时内容是完整、一致的 */
  end(turnId: string): Promise<RecordOf<'turn_end'>['body']>
  /** 关掉会话管理，和程序退出时一样 */
  stop(): Promise<void>
}

/** 按 offset 把实时片段盖在一起，和网页的做法一样 */
function textsOf(live: LiveEvent[]): Map<string, string> {
  const texts = new Map<string, string>()
  for (const event of live) {
    if (event.kind !== 'message_delta') continue
    const before = texts.get(event.messageId) ?? ''
    texts.set(event.messageId, before.slice(0, event.offset) + event.text)
  }
  return texts
}

async function startChat(
  bench: Pick<Bench, 'agent' | 'driver' | 'dir' | 'processes'>,
  stateDir: string,
  idleMs: number,
): Promise<Chat> {
  const spool = await openSpool(join(stateDir, 'spool'))
  const marks = await openRunningTurns(join(stateDir, 'running'))
  const live: LiveEvent[] = []
  const leftAtEnd = new Map<string, Process[]>()
  const answered = new Set<string>()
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
  const manager = createSessionManager({
    drivers: { [bench.agent]: bench.driver },
    records: {
      append(sessionId, record, lastSeq) {
        if (record.kind === 'turn_end') leftAtEnd.set(record.turnId, bench.processes())
        return spool.append(sessionId, record, lastSeq)
      },
    },
    runningTurns: marks,
    live: {
      emit(sessionId, turnId, event) {
        check({ type: 'live', sessionId, turnId, event })
        live.push(event)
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

  const chat: Chat = {
    chosen: {},
    live,
    leftAtEnd,
    records,
    get options() {
      return options
    },
    get nativeSessionId() {
      expect(nativeSessionId !== null, 'the session has a native id')
      return nativeSessionId
    },
    async send(text) {
      const turnId = `turn-${++turns}`
      const options = chat.chosen
      const p = { ...params(), turnId, text, nativeSessionId, options, lastSeq: 0 }
      nativeSessionId = (await manager.prompt(p)).nativeSessionId
      return turnId
    },
    cancel: (turnId) => manager.cancel(SESSION, turnId),
    async answer({ approvalId, options: offered }, kind) {
      const option = offered.find((o) => o.kind === kind)
      expect(option, `an approval offers ${kind}`)
      await manager.answerApproval(SESSION, approvalId, option.optionId)
      answered.add(approvalId)
    },
    async setOption(option, value) {
      const known = { nativeSessionId: chat.nativeSessionId, options: chat.chosen }
      return (await manager.setOption({ ...params(), ...known, option, value })).options
    },
    async approval(turnId) {
      const next = () => {
        const waiting = records(turnId, 'approval_requested')
          .map((record) => record.body)
          .find((approval) => !answered.has(approval.approvalId))
        if (waiting) return { waiting }
        return records(turnId, 'turn_end').length > 0 ? { waiting: undefined } : undefined
      }
      return (await until('the turn ends or asks for approval', TURN_MS, next)).waiting
    },
    async end(turnId) {
      const end = await until('the turn ends', TURN_MS, () => records(turnId, 'turn_end')[0])
      await until('the mark of a running turn is cleared', 5000, () =>
        marks.all().length === 0 ? true : undefined,
      )
      const kinds = all(turnId).map((record) => record.kind)
      expect(kinds.indexOf('turn_end') === kinds.length - 1, 'the end of a turn is its last record')
      const ids = (kind: 'approval_requested' | 'approval_resolved') =>
        records(turnId, kind).map((record) => record.body.approvalId)
      expect(
        `${ids('approval_requested').sort()}` === `${ids('approval_resolved').sort()}`,
        'every approval has exactly one result',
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
      return end.body
    },
    stop: () => manager.stop(),
  }
  return chat
}

/** `root` 是这一项自己的目录 */
export async function createBench(input: {
  agent: AgentKind
  driver: AgentDriver
  root: string
}): Promise<Bench & { close(): Promise<void> }> {
  const { agent, root } = input
  const dir = join(root, 'work')
  await mkdir(dir, { recursive: true })
  const chats: Chat[] = []
  const sessions: DriverSession[] = []
  const driver: AgentDriver = {
    ...input.driver,
    async open(options) {
      const session = await input.driver.open(options)
      sessions.push(session)
      return session
    },
  }
  const processes = () => processesOf(root)
  return {
    agent,
    driver,
    dir,
    processes,
    async chat({ idleMs = 600_000 } = {}) {
      const state = join(root, `state-${chats.length + 1}`)
      const chat = await startChat({ agent, driver, dir, processes }, state, idleMs)
      chats.push(chat)
      return chat
    },
    async close() {
      await Promise.all(chats.map((chat) => chat.stop()))
      await Promise.all(sessions.map((session) => session.close()))
    },
  }
}
