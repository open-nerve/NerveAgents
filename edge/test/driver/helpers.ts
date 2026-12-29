// 驱动测试共用：起假 agent、按顺序读事件、确认进程没了
import { readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import { codexProfile } from '../../src/agents/codex.js'
import { createAcpDriver } from '../../src/driver/acp/acp-driver.js'
import type {
  AgentDriver,
  AgentProfile,
  DriverEvent,
  DriverSession,
} from '../../src/driver/types.js'
import { fakeAgent, type Scenario } from '../fake-agent/scenario.js'

export type Fake = Awaited<ReturnType<typeof fakeAgent>>
type Approval = Extract<DriverEvent, { type: 'approval_requested' }>
type OpenInput = Parameters<ReturnType<typeof createAcpDriver>['open']>[0]

const fakes: Fake[] = []
const sessions: DriverSession[] = []
const drivers: AgentDriver[] = []

export async function cleanup(): Promise<void> {
  await Promise.all(sessions.splice(0).map((session) => session.close()))
  await Promise.all(drivers.splice(0).map((driver) => driver.close()))
  for (const fake of fakes.splice(0)) await fake.cleanup()
}

// 起 Node 进程的等待：机器忙的时候一秒不够
export const slow = { timeout: 10_000 }

export async function fake(scenario: Scenario = {}): Promise<Fake> {
  const created = await fakeAgent(scenario)
  fakes.push(created)
  return created
}

export const profileOf = (f: Fake): AgentProfile => ({
  ...codexProfile({ cliPath: f.cliPath, adapterCommand: f.command }),
  env: f.env,
})

export type DriverOptions = Parameters<typeof createAcpDriver>[1]

export function driverOf(f: Fake, opts?: DriverOptions, profile: Partial<AgentProfile> = {}) {
  const driver = createAcpDriver({ ...profileOf(f), ...profile }, opts)
  drivers.push(driver)
  return driver
}

export async function openOn(f: Fake, input: Omit<OpenInput, 'cwd'> = {}) {
  const session = await driverOf(f).open({ cwd: f.dir, ...input })
  sessions.push(session)
  return session
}

export async function open(scenario: Scenario = {}, input: Omit<OpenInput, 'cwd'> = {}) {
  const f = await fake(scenario)
  const session = await openOn(f, input)
  return { f, session, ...reader(session) }
}

/** 按顺序读事件；每次读到指定类型的那一条为止 */
export function reader(session: DriverSession) {
  const iterator = session.events[Symbol.asyncIterator]()
  async function until(type: DriverEvent['type']): Promise<DriverEvent[]> {
    const seen: DriverEvent[] = []
    for (;;) {
      const next = await iterator.next()
      if (next.done) throw new Error(`events ended before ${type}: ${JSON.stringify(seen)}`)
      seen.push(next.value)
      if (next.value.type === type) return seen
    }
  }
  const approval = async () => (await until('approval_requested')).at(-1) as Approval
  return { until, approval, ended: async () => (await iterator.next()).done }
}

export async function alive(pid: number): Promise<boolean> {
  const text = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => undefined)
  return text !== undefined && text[text.lastIndexOf(')') + 2] !== 'Z'
}

/** 剧本用 `toolId` 留下的命令：带着它的 shell，和子进程 */
export async function commandPids(f: Fake, pidFile: string): Promise<number[]> {
  const pid = Number(await readFile(join(f.dir, pidFile), 'utf8'))
  const stat = await readFile(`/proc/${pid}/stat`, 'latin1')
  return [Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]), pid]
}

/** 进程组里还活着的进程。同步读，调用的那一刻是什么就是什么 */
export function groupMembers(group: number): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => {
      let stat: string
      try {
        stat = readFileSync(`/proc/${pid}/stat`, 'latin1')
      } catch {
        return false
      }
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return Number(pgrp) === group && state !== 'Z'
    })
}

/** 假 agent 起过的适配器，和它们组里的进程，这一刻还活着的 */
export async function adaptersOf(f: Fake): Promise<number[]> {
  const pids = [...new Set((await f.log()).map((entry) => entry.pid))]
  return pids.flatMap(groupMembers)
}

/** 假 agent 起过的适配器进程都没了 */
export async function expectNoAdapters(f: Fake): Promise<void> {
  await vi.waitFor(async () => expect(await adaptersOf(f)).toEqual([]), slow)
}

export const methodsSeen = async (f: Fake) => (await f.log()).map((entry) => entry.method)
