import { arch, hostname, platform } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus, EdgeToCenter } from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { createStatusReporter } from '../../src/link/status.js'
import { manualClock, stubDriver } from '../session/helpers.js'
import { gate } from '../store/helpers.js'
import { memoryLog } from './helpers.js'

const USUAL = 5 * 60_000
const SOON = 30_000

const known = { kind: 'codex', minVersion: '0.140.0', verifiedVersion: '0.150.0' } as const
const fine: AgentStatus = {
  ...known,
  ...{ installed: true, version: '0.150.0', signedIn: true, plan: 'Pro' },
}
const missing: AgentStatus = { ...known, installed: false }
const signedOut: AgentStatus = { ...known, installed: true, version: '0.150.0', signedIn: false }
const tooOld: AgentStatus = { ...known, installed: true, version: '0.139.9' }
/** 没问到登录没有 */
const unasked: AgentStatus = { ...known, installed: true, version: '0.150.0' }

type Answer = AgentStatus | Promise<AgentStatus> | Error

function start(first: Answer = fine) {
  const clock = manualClock()
  const { log, lines } = memoryLog()
  const sent: EdgeToCenter[] = []
  let answer = first
  let asked = 0
  const reporter = createStatusReporter({
    drivers: {
      codex: {
        ...stubDriver(() => {}),
        detect() {
          asked++
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
        },
      },
    },
    uplink: {
      send(m) {
        parseEdgeToCenter(JSON.stringify(m))
        sent.push(m)
      },
    },
    clock,
    log,
  })
  return {
    reporter,
    clock,
    lines,
    sent,
    asked: () => asked,
    /** 报过的，每次报的是什么 */
    reported: () => sent.map((m) => (m.type === 'machine_status' ? m.agents : m)),
    /** 之后检测出来是这个 */
    becomes: (next: Answer) => void (answer = next),
    /** 这么久之后才再检测一次。返回时检测完了 */
    async after(ms: number) {
      const before = asked
      await vi.waitFor(() => expect(clock.pending()).toBe(1))
      clock.advance(ms - 1)
      expect(asked).toBe(before)
      clock.advance(1)
      expect(asked).toBe(before + 1)
      await vi.waitFor(() => expect(clock.pending()).toBe(1))
    },
  }
}

describe('the status of the machine', () => {
  it('is what the system and the agents say, and nothing else', async () => {
    const s = start()
    expect(s.reporter.latest).toBeUndefined()
    await vi.waitFor(() => expect(s.sent).toHaveLength(1))
    const os = { platform: platform(), arch: arch(), hostname: hostname() }
    expect(s.sent).toEqual([{ type: 'machine_status', os, agents: [fine] }])
    expect(s.reporter.latest).toEqual(s.sent[0])
  })

  it('is reported on every connection, also without a change', async () => {
    const s = start()
    await vi.waitFor(() => expect(s.sent).toHaveLength(1))
    s.reporter.online()
    s.reporter.online()
    expect(s.reported()).toEqual([[fine], [fine], [fine]])
    expect(s.asked()).toBe(1)
  })

  it('is reported when the first detection is done, if the connection was faster', async () => {
    let done: (status: AgentStatus) => void = () => {}
    const s = start(new Promise((resolve) => (done = resolve)))
    s.reporter.online()
    expect(s.sent).toEqual([])
    done(fine)
    await vi.waitFor(() => expect(s.reported()).toEqual([[fine]]))
  })
})

describe('detecting again', () => {
  it('every 5 minutes, and reports only a change', async () => {
    const s = start()
    await s.after(USUAL)
    await s.after(USUAL)
    expect(s.reported()).toEqual([[fine]])
    const newer = { ...fine, version: '0.151.0' }
    s.becomes(newer)
    await s.after(USUAL)
    await s.after(USUAL)
    expect(s.reported()).toEqual([[fine], [newer]])
    expect(s.reporter.latest?.agents).toEqual([newer])
  })

  it.each([
    ['is not installed', missing],
    ['is not signed in', signedOut],
    ['is too old', tooOld],
  ])('every 30 seconds while the agent %s', async (_, status) => {
    const s = start(status)
    await s.after(SOON)
    await s.after(SOON)
    expect(s.reported()).toEqual([[status]])
    s.becomes(fine)
    await s.after(SOON)
    expect(s.reported()).toEqual([[status], [fine]])
    await s.after(USUAL)
  })

  it('does not take an unanswered question about the sign-in for a change', async () => {
    const s = start(fine)
    s.becomes(unasked)
    await s.after(USUAL)
    expect(s.reported()).toEqual([[fine]])

    // 别的变了照样报，登录状态是上次的
    s.becomes({ ...unasked, version: '0.151.0' })
    await s.after(USUAL)
    expect(s.reported().at(-1)).toEqual([{ ...fine, version: '0.151.0' }])

    s.becomes(signedOut)
    await s.after(USUAL)
    s.becomes(unasked)
    await s.after(SOON)
    await s.after(SOON)
    expect(s.reported()).toHaveLength(3)
    expect(s.reported().at(-1)).toEqual([signedOut])
  })

  it('reports an answer without a plan, and an agent that is gone, as they are', async () => {
    const s = start(fine)
    const noPlan: AgentStatus = { ...unasked, signedIn: true }
    s.becomes(noPlan)
    await s.after(USUAL)
    s.becomes(missing)
    await s.after(USUAL)
    expect(s.reported()).toEqual([[fine], [noPlan], [missing]])
  })

  it('never runs twice at a time', async () => {
    const s = start()
    await vi.waitFor(() => expect(s.sent).toHaveLength(1))
    const slow = gate()
    s.becomes(slow.opened.then(() => fine))
    s.clock.advance(USUAL)
    s.clock.advance(10 * USUAL)
    s.reporter.online()
    expect(s.asked()).toBe(2)
    slow.open()
    await s.after(USUAL)
  })

  it('every 30 seconds as long as nothing is known about an agent', async () => {
    const s = start(new Error('SECRET'))
    await s.after(SOON)
    await s.after(SOON)
    expect(s.reported()).toEqual([[]])
    s.becomes(fine)
    await s.after(SOON)
    expect(s.reported()).toEqual([[], [fine]])
    await s.after(USUAL)
  })

  it('goes on after a detection that has failed, with what was known', async () => {
    const s = start()
    await vi.waitFor(() => expect(s.sent).toHaveLength(1))
    s.becomes(new Error('SECRET'))
    await s.after(USUAL)
    expect(s.reported()).toEqual([[fine]])
    expect(s.lines).toEqual([
      {
        level: 'warn',
        message: 'agent not detected',
        fields: { agent: 'codex', code: 'internal' },
      },
    ])
    s.becomes(signedOut)
    await s.after(USUAL)
    expect(s.reported()).toEqual([[fine], [signedOut]])
  })
})

describe('stopping', () => {
  it('waits for the detection that is running, and reports nothing after that', async () => {
    const slow = gate()
    const s = start(slow.opened.then(() => fine))
    let stopped = false
    const stopping = s.reporter.stop().then(() => (stopped = true))
    await new Promise((resolve) => setImmediate(resolve))
    expect(stopped).toBe(false)
    slow.open()
    await stopping
    expect(s.sent).toEqual([])
    expect(s.clock.pending()).toBe(0)
  })

  it('does not detect any more', async () => {
    const s = start()
    await vi.waitFor(() => expect(s.clock.pending()).toBe(1))
    await s.reporter.stop()
    s.clock.advance(10 * USUAL)
    expect(s.asked()).toBe(1)
    expect(s.clock.pending()).toBe(0)
  })
})

it('只在重新核对驱动和 CLI 版本后报告对应读取能力，探测失败不沿用旧能力', async () => {
  const clock = manualClock()
  const sent: EdgeToCenter[] = []
  const { log } = memoryLog()
  let status = fine
  const tools = vi.fn(async (current: AgentStatus) => {
    if (current.version !== fine.version) throw new Error()
    return [
      {
        driver: 'codex',
        format: 1,
        version: current.version!,
        itemType: 'fileChange',
        runtime: 'unsupported',
        history: 'changes',
      },
    ] as const
  })
  const reporter = createStatusReporter({
    clock,
    log,
    drivers: { codex: { ...stubDriver(() => {}), detect: async () => status, toolReaders: tools } },
    uplink: {
      send(m) {
        parseEdgeToCenter(JSON.stringify(m))
        sent.push(m)
      },
    },
  })
  await vi.waitFor(() => expect(reporter.latest?.toolReaders?.[0]?.history).toBe('changes'))
  status = { ...fine, version: '0.151.0' }
  reporter.online()
  expect(sent.at(-1)).not.toHaveProperty('toolReaders')
  await vi.waitFor(() => expect(reporter.latest?.agents).toEqual([status]))
  expect(tools).toHaveBeenCalledTimes(2)
  expect(reporter.latest).not.toHaveProperty('toolReaders')
  status = fine
  reporter.online()
  await vi.waitFor(() => expect(reporter.latest?.toolReaders?.[0]?.runtime).toBe('unsupported'))
  expect(tools).toHaveBeenCalledTimes(3)
  await reporter.stop()
  expect(clock.pending()).toBe(0)
})
