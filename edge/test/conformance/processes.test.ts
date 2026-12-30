import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { expect, it, onTestFinished } from 'vitest'
import { createBench, stillRunning, within, type Bench } from '../../conformance/harness.js'

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'nerveagents-processes-'))
  const unused = async (): Promise<never> => {
    throw new Error('this test never runs an agent')
  }
  const bench = await createBench({
    agent: 'codex',
    driver: {
      blockedCommands: [],
      detect: unused,
      listOptions: unused,
      open: unused,
      async close() {},
    },
    root,
    signal: AbortSignal.timeout(5000),
    note() {},
  })
  onTestFinished(async () => {
    await bench.close()
    await rm(root, { recursive: true, force: true })
  })
  return bench
}

// 所有候选进程都由本测试创建。用不同环境模拟从另一个终端进入相同目录的进程。
async function sleeper(bench: Bench, marker = process.env.NERVEAGENTS_CONFORMANCE) {
  const child = spawn('/usr/bin/sleep', ['30'], {
    cwd: bench.dir,
    env: marker ? { NERVEAGENTS_CONFORMANCE: marker } : {},
    stdio: 'ignore',
  })
  const ended = once(child, 'exit')
  onTestFinished(async () => {
    child.kill('SIGKILL')
    await within('the test child exits', 2000, ended)
  })
  await once(child, 'spawn')
  const found = bench.processes().find((p) => p.pid === child.pid)
  expect(found).toBeDefined()
  return { target: found!, ended }
}

it('reports but does not kill an unmarked or differently marked process in the same directory', async () => {
  const bench = await setup()
  for (const mark of ['', 'other-run']) {
    const { target } = await sleeper(bench, mark)
    expect(bench.kill(target)).toBe(false)
    expect(stillRunning([target])).toEqual([target])
  }
})

it('does not confuse a reused pid with the original process, even with the same marker', async () => {
  const bench = await setup()
  const { target } = await sleeper(bench)
  const stale = { ...target, start: '0' }
  expect(stillRunning([stale])).toEqual([])
  expect(bench.kill(stale)).toBe(false)
  expect(stillRunning([target])).toEqual([target])
})

it('can stop only its own process after the driver closes and restores the environment', async () => {
  const before = process.env.NERVEAGENTS_CONFORMANCE
  const bench = await setup()
  const { target, ended } = await sleeper(bench)
  await bench.close()
  expect(process.env.NERVEAGENTS_CONFORMANCE).toBe(before)
  expect(bench.kill(target)).toBe(true)
  expect(await within('the marked process exits', 2000, ended)).toEqual([null, 'SIGKILL'])
})
