// 机器的状态：什么系统，装了哪些 agent、能不能用。定时检测，有变化才报
import { arch, hostname, platform } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import type { AgentKind, AgentStatus, MachineStatus } from '@nerveagents/protocol'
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

  /** 检测不成就当没有变 */
  async function ask([kind, driver]: [string, AgentDriver]): Promise<AgentStatus[]> {
    const before = latest?.agents.find((agent) => agent.kind === kind)
    try {
      return [fillIn(await driver.detect(), before)]
    } catch (error) {
      log.warn('agent not detected', { agent: kind, code: codeOf(error) })
      return before ? [before] : []
    }
  }

  async function detect(): Promise<void> {
    const agents = (await Promise.all(Object.entries(drivers).map(ask))).flat()
    if (stopped) return
    const os = { platform: platform(), arch: arch(), hostname: hostname() }
    const found: MachineStatus = { type: 'machine_status', os, agents }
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
      if (latest) uplink.send(latest)
    },
    async stop() {
      stopped = true
      cancelTimer()
      await running
    },
    get latest() {
      return latest
    },
  }
}
