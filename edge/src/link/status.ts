// 机器的状态：什么系统，装了哪些 agent、能不能用。定时检测，有变化才报
import { arch, hostname, platform } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import type {
  AgentKind,
  AgentStatus,
  MachineStatus,
  ToolReaderCapability,
} from '@nerveagents/protocol'
import type { Clock } from '../clock.js'
import type { AgentDriver } from '../driver/types.js'
import { compareVersions } from '../driver/version.js'
import { codeOf } from '../errors.js'
import type { Logger } from '../log.js'
import type { Uplink } from './uplink.js'

const USUAL_MS = 5 * 60_000
/** 用户正在机器上安装、登录或者升级的话，弄好之后很快就能用。还不知道能不能用的也一样 */
const UNUSABLE_MS = 30_000

export interface StatusReporter {
  /** 每次连上都报一次最近的，在 `uplink.online` 之后叫 */
  online(): void
  /** 正在检测的话等它做完，结果不报了 */
  stop(): Promise<void>
  readonly latest: MachineStatus | undefined
}

const isUnusable = ({ installed, version, minVersion, signedIn }: AgentStatus) =>
  !installed ||
  signedIn === false ||
  (version !== undefined && minVersion !== undefined && compareVersions(version, minVersion) < 0)

/** 没问到登录没有的，沿用上次知道的。没装的没有登录可言 */
function fillIn(now: AgentStatus, before: AgentStatus | undefined): AgentStatus {
  if (!now.installed || now.signedIn !== undefined || before?.signedIn === undefined) return now
  const { signedIn, plan } = before
  return { ...now, signedIn, ...(plan !== undefined && { plan }) }
}

/** 马上开始第一次检测 */
export function createStatusReporter(deps: {
  drivers: Partial<Record<AgentKind, AgentDriver>>
  uplink: Pick<Uplink, 'send'>
  clock: Clock
  log: Logger
}): StatusReporter {
  const { drivers, uplink, clock, log } = deps
  let latest: MachineStatus | undefined
  let stopped = false
  let cancelTimer = () => {}

  const probes = Object.values(drivers).some((d) => d.toolReaders)
  let generation = 0
  let active = false
  const lifetime = new AbortController()
  async function ask([kind, driver]: [string, AgentDriver]) {
    const before = latest?.agents.find((agent) => agent.kind === kind)
    let current: AgentStatus
    try {
      current = await driver.detect()
    } catch (error) {
      log.warn('agent not detected', { agent: kind, code: codeOf(error) })
      return { agents: before ? [before] : [], readers: [] }
    }
    let readers: readonly ToolReaderCapability[] = []
    if (driver.toolReaders && !isUnusable(current)) {
      try {
        readers = await driver.toolReaders(
          current,
          AbortSignal.any([lifetime.signal, AbortSignal.timeout(2000)]),
        )
      } catch {
        /* 这个版本或这次连接尚未核实，不继承上次的入口。 */
      }
    }
    return { agents: [fillIn(current, before)], readers }
  }
  async function detect(): Promise<void> {
    active = true
    const epoch = generation
    const states = await Promise.all(Object.entries(drivers).map(ask))
    if (stopped) return
    if (epoch !== generation) return detect()
    active = false
    const agents = states.flatMap((s) => s.agents)
    const toolReaders = states.flatMap((s) => s.readers)
    const os = { platform: platform(), arch: arch(), hostname: hostname() }
    const found: MachineStatus = {
      type: 'machine_status',
      os,
      agents,
      ...(toolReaders.length && { toolReaders }),
    }
    if (!isDeepStrictEqual(found, latest)) {
      latest = found
      uplink.send(found)
    }
    // 一次都没有检测成的，不在里面
    const isIncomplete = agents.length < Object.keys(drivers).length
    const ms = isIncomplete || agents.some(isUnusable) ? UNUSABLE_MS : USUAL_MS
    // 做完才排下一次，所以不会有两次同时在做
    cancelTimer = clock.after(ms, () => {
      running = detect()
    })
  }
  let running = detect()

  return {
    online() {
      if (stopped) return
      if (probes) {
        if (latest) latest = { type: 'machine_status', os: latest.os, agents: latest.agents }
        generation++
        cancelTimer()
        if (!active) running = detect()
      }
      if (latest) uplink.send(latest)
    },
    async stop() {
      stopped = true
      lifetime.abort()
      cancelTimer()
      await running
    },
    get latest() {
      return latest
    },
  }
}
