// 管所有会话：打开和关掉适配器，保证一个会话同一时间只有一个回合。这里不认识 ACP
import type {
  ListOptionsParams,
  ListOptionsResult,
  PromptParams,
  PromptResult,
  SetOptionParams,
  SetOptionResult,
} from '@nerveagents/protocol'
import { EdgeError } from '../errors.js'
import { checkId } from '../store/files.js'
import { driverFor, Session, type DeferClear, type SessionManagerDeps } from './session.js'

export type { InfoSink, LiveSink, SessionManagerDeps } from './session.js'
export type { RecordSink } from './turn.js'

export interface SessionManager {
  /** 消息交给 agent 之后就返回，不等回合结束 */
  prompt(p: PromptParams, deferClear?: DeferClear, commandId?: string): Promise<PromptResult>
  cancel(sessionId: string, turnId: string): Promise<void>
  rejectApproval(sessionId: string, turnId: string, approvalId: string): void
  answerApproval(
    sessionId: string,
    approvalId: string,
    optionId: string,
    commandId?: string,
  ): Promise<void>
  setOption(p: SetOptionParams): Promise<SetOptionResult>
  /** 会话已被删除：不再写它的记录，进程没了才返回 */
  closeSession(sessionId: string): Promise<void>
  setWatching(sessionId: string, on: boolean): void
  listOptions(p: ListOptionsParams): Promise<ListOptionsResult>
  runningTurns(): { sessionId: string; turnId: string }[]
  /** 适配器开着 */
  isOpen(sessionId: string): boolean
  /** 进行中的回合记为 interrupted，关掉所有适配器。之后的调用都拒绝 */
  stop(): Promise<void>
}

/** 不准的命令。适配器认命令时不分大小写，斜杠前后的空白都不算 */
function refuseBlocked(text: string, blocked: readonly string[]): void {
  const name = /^\s*\/\s*(\S+)/.exec(text)?.[1]?.toLowerCase()
  if (name === undefined || !blocked.includes(name)) return
  // 只说是哪个命令，不带用户写的别的内容
  throw new EdgeError(
    'agent_command_not_allowed',
    `/${name} is not passed on: it touches the account that the agent CLI is signed in with`,
  )
}

export function createSessionManager(deps: SessionManagerDeps): SessionManager {
  const sessions = new Map<string, Session>()
  const stopping = new AbortController()
  const { signal } = stopping
  /** 正在取选项的，停止时要等它们的进程没了 */
  const listing = new Set<Promise<unknown>>()
  let stopped: Promise<void> | undefined

  function sessionOf(sessionId: string): Session {
    let session = sessions.get(sessionId)
    if (!session) {
      session = new Session(sessionId, deps, () => {
        // 旧指令结果可能在已重开同名会话后才写成。只能释放原来的实例。
        if (sessions.get(sessionId) === session) sessions.delete(sessionId)
      })
      sessions.set(sessionId, session)
    }
    return session
  }

  // 都写成 async：抛出的错误一律从返回的 Promise 里出来
  return {
    async prompt(p, deferClear, commandId) {
      signal.throwIfAborted()
      checkId(p.sessionId)
      refuseBlocked(p.text, driverFor(deps, p.agent).blockedCommands)
      return sessionOf(p.sessionId).prompt(p, deferClear, commandId)
    },

    async cancel(sessionId, turnId) {
      const session = sessions.get(sessionId)
      if (!session) throw new EdgeError('no_turn_in_progress', 'this turn is not running')
      session.cancel(turnId)
    },

    rejectApproval(sessionId, turnId, approvalId) {
      sessions.get(sessionId)?.rejectApproval(turnId, approvalId)
    },

    async answerApproval(sessionId, approvalId, optionId, commandId) {
      const session = sessions.get(sessionId)
      if (!session) throw new EdgeError('approval_not_pending', 'the approval is not pending')
      await session.answer(approvalId, optionId, commandId)
    },

    async setOption(p) {
      signal.throwIfAborted()
      checkId(p.sessionId)
      return sessionOf(p.sessionId).setOption(p)
    },

    async closeSession(sessionId) {
      signal.throwIfAborted()
      checkId(sessionId)
      if (deps.recovery?.busy(sessionId)) await deps.recovery.drop(sessionId)
      // 上次启动留下的标记也要清掉，不然下次启动又会打开它
      const marked = deps.runningTurns.all().some((turn) => turn.sessionId === sessionId)
      if (marked || sessions.has(sessionId)) await sessionOf(sessionId).close()
    },

    setWatching(sessionId, on) {
      if (on) sessionOf(sessionId).setWatching(true)
      else sessions.get(sessionId)?.setWatching(false)
    },

    async listOptions({ agent, cwd }) {
      signal.throwIfAborted()
      const asked = driverFor(deps, agent).listOptions(cwd, signal)
      listing.add(asked)
      try {
        return { options: await asked }
      } finally {
        listing.delete(asked)
      }
    },

    runningTurns: () =>
      [...sessions].flatMap(([sessionId, { runningTurnId: turnId }]) =>
        turnId === undefined ? [] : [{ sessionId, turnId }],
      ),

    isOpen: (sessionId) => sessions.get(sessionId)?.isOpen ?? false,

    stop() {
      stopped ??= (async () => {
        stopping.abort(new EdgeError('command_undelivered', 'the edge program is stopping'))
        await Promise.all([
          ...[...sessions.values()].map((session) => session.stop(signal.reason)),
          Promise.allSettled(listing),
          deps.recovery?.stop(),
        ])
        // 问过登录状态和选项的适配器还在后台收拾
        await Promise.all(Object.values(deps.drivers).map((driver) => driver.close()))
      })()
      return stopped
    },
  }
}
