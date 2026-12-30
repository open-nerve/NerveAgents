// 把各部分接成一个程序：按什么次序启动，中心的消息交给谁，按什么次序停止
import { join } from 'node:path'
import type { AgentStatus, CenterToEdge } from '@nerveagents/protocol'
import pkg from '../package.json' with { type: 'json' }
import { agentProfiles } from './agents/index.js'
import { checkDir } from './checkdir.js'
import { systemClock, type Clock } from './clock.js'
import type { EdgeConfig } from './config/config.js'
import { createAcpDriver } from './driver/acp/acp-driver.js'
import { codeOf, EdgeError } from './errors.js'
import { createCommandHandler } from './link/commands.js'
import { createConnection, type LinkState } from './link/connection.js'
import { createStatusReporter } from './link/status.js'
import { createToolDetails } from './link/tool-detail.js'
import { createUplink } from './link/uplink.js'
import { createLogger, type Logger } from './log.js'
import { createRecovery } from './recovery.js'
import { createSessionManager } from './session/session-manager.js'
import type { ActiveGeneration } from './store/generation.js'
import { openCommandStore } from './store/commands.js'
import { openRunningTurns } from './store/running-turns.js'
import { openSpool } from './store/spool.js'

/** 停止时回合都结束了以后，剩下的事最多再做这么久 */
const LAST_MS = 5000

export interface EdgeStatus {
  link: LinkState
  /** 连不上的原因，给人看 */
  problem?: string
  /** 上次没做完的还在收尾，之后才连中心 */
  recovering: boolean
  /** 第一次检测完才有 */
  agents?: AgentStatus[]
  runningTurns: number
  /** 中心还没有确认的 */
  waitingRecords: number
  /** 启动时各有几个文件是坏的 */
  damaged: { spool: number; commands: number; turns: number }
}

/** 存储都打开了就返回，恢复和连接在后面接着做。打不开就抛出 */
export async function runEdge(
  config: EdgeConfig,
  {
    generation,
    clock = systemClock,
    log = createLogger(),
  }: { generation: ActiveGeneration; clock?: Clock; log?: Logger },
): Promise<{ status(): EdgeStatus; stop(): Promise<void> }> {
  // 重新接入会换机器编号，旧的留下的就不会混进来
  if (
    generation.machineId !== config.machineId ||
    generation.directory !== join(config.home, 'machines', config.machineId, 'v2')
  )
    throw new EdgeError('storage_error', 'Cannot open a different machine generation.')
  const dirOf = (name: string) => join(generation.directory, name)
  const spool = await openSpool(dirOf('spool'))
  const commands = await openCommandStore(dirOf('commands'))
  const runningTurns = await openRunningTurns(dirOf('turns'))
  const damaged = {
    spool: spool.damaged.length,
    commands: commands.damaged.length,
    turns: runningTurns.damaged.length,
  }
  if (Object.values(damaged).some((count) => count > 0)) {
    log.warn('damaged files found', damaged)
  }

  const drivers = { codex: createAcpDriver(agentProfiles.codex(config.codex), { log }) }
  const checkOwnDir = (path: string) => checkDir(path, config.allowedRoots)
  const connection = createConnection({ config, edgeVersion: pkg.version, clock, log })
  const uplink = createUplink({
    connection,
    spool,
    invalidateDetails: (id, record) => details.invalidate(id, record),
    rejectApproval: (sessionId, turnId, approvalId) =>
      sessions.rejectApproval(sessionId, turnId, approvalId),
    rewatch: (sessionId) => handler.rewatch(sessionId),
    isOpen: (sessionId) => sessions.isOpen(sessionId),
    clock,
    log,
  })
  const stopping = new AbortController()
  const { signal } = stopping
  const recovery = createRecovery({
    drivers,
    runningTurns,
    commands,
    clock,
    log,
    signal,
    checkDir: checkOwnDir,
    spool: { ...spool, append: uplink.append },
    retryResult: (...args) => handler.retryResult(...args),
  })
  const sessions = createSessionManager({
    recovery,
    drivers,
    checkDir: checkOwnDir,
    records: uplink,
    live: uplink.live,
    info: uplink.info,
    runningTurns,
    clock,
    idleMs: config.idleMinutes * 60_000,
    log,
  })
  const handler = createCommandHandler({
    uplink,
    store: commands,
    sessions,
    checkDir: checkOwnDir,
    clock,
    log,
  })
  const reporter = createStatusReporter({ drivers, uplink, clock, log })

  const details = createToolDetails({
    clock,
    uplink,
    runningTurns,
    drivers,
    machineId: config.machineId,
    readers: () => reporter.latest?.toolReaders,
    checkDir: (path, options) => checkDir(path, config.allowedRoots, options),
  })

  let recovering = true
  const started = attempt('recovery', recovery.start).then(() => {
    recovering = false
    if (!signal.aborted) connect()
  })

  async function attempt(step: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run()
    } catch (error) {
      log.error('a step has failed', { step, code: codeOf(error) })
    }
  }

  function connect(): void {
    connection.start({
      online(source) {
        uplink.online(source)
        reporter.online()
      },
      message: receive,
      offline() {
        uplink.offline()
        handler.offline()
      },
      state(state) {
        if (state === 'revoked') endWork()
      },
    })
  }

  function receive(m: CenterToEdge, source: symbol): void {
    switch (m.type) {
      case 'tool_detail_read':
      case 'tool_detail_cancel':
        return details.receive(m, source)
      case 'command':
        return handler.received(m)
      case 'command_result_ack':
        return handler.acked(m.commandId)
      case 'commands_pending':
        return handler.pending(m.commandIds)
      case 'records_ack':
        return uplink.acked(m, source)
      case 'records_paused':
        return uplink.pause(m.sessionId, source)
      case 'session_gone':
        // 先禁止回看，不等前面的执行指令收尾。
        uplink.gone(m.sessionId)
        return handler.gone(m.sessionId)
      case 'watch':
        return handler.watch(m.sessionId, m.on)
    }
  }

  let ending: { handled: Promise<void>; ended: Promise<void> } | undefined
  /** 不再接活，打断正在做的。`ended` 之后适配器都没了，`handled` 之后指令都有了结果 */
  function endWork() {
    ending ??= {
      // 不等它：它在等的事，要下面这句来打断
      handled: attempt('commands', () => handler.stop()),
      ended: attempt('sessions', () =>
        Promise.all([details.stop(), reporter.stop(), sessions.stop()]),
      ),
    }
    return ending
  }

  async function shutDown(): Promise<void> {
    stopping.abort(new EdgeError('command_undelivered', 'the edge program is stopping'))
    const { handled, ended } = endWork()
    await Promise.all([started, ended])
    const start = clock.monotonic()
    await new Promise<void>((resolve) => {
      const cancel = clock.after(LAST_MS, resolve)
      void handled.then(cancel).then(resolve)
    })
    const left = LAST_MS - (clock.monotonic() - start)
    // 没来得及的留在本机，下次启动再发
    if (left > 0) await uplink.settled(left)
    await connection.stop()
  }
  let stopped: Promise<void> | undefined

  return {
    status() {
      const { state: link, problem } = connection
      const agents = reporter.latest?.agents
      return {
        link,
        ...(problem !== undefined && { problem }),
        recovering,
        ...(agents && { agents }),
        runningTurns: sessions.runningTurns().length,
        waitingRecords: spool.pendingCount(),
        damaged,
      }
    },
    stop: () => (stopped ??= shutDown()),
  }
}
