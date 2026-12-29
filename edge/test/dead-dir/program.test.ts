import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { build } from 'tsup'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import config from '../../tsup.config.js'
import {
  commandWithDeadDirs,
  deafCommand,
  endProcess,
  isAlive,
  makeDeadDir,
  pidIn,
  stuckOn,
} from './helpers.js'
import type { Task } from './program.js'

/** 真实路径。`dist` 是打包出来的，`good` 能用，`dead` 会卡住 */
let top: string
let dead: string
const programs: ChildProcess[] = []
const at = (...names: string[]) => join(top, ...names)

beforeAll(async () => {
  top = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-program-')))
  await mkdir(at('good'))
  dead = await makeDeadDir(top)
  // 和正式的一样打包，只多一个入口、换一个地方
  const { entry } = config as { entry: Record<string, string> }
  const program = fileURLToPath(new URL('./program.ts', import.meta.url))
  const more = { entry: { ...entry, program }, outDir: at('dist'), silent: true }
  await build({ ...config, ...more, config: false })
  await writeFile(at('package.json'), '{"type":"module"}')
}, 60_000)

afterAll(async () => {
  // 测试没通过的话，它们可能还在：卡在管道上的，删掉管道也不会结束
  for (const program of programs) program.kill('SIGKILL')
  for (const pid of await stuckOn(dead)) await endProcess(pid, top)
  await rm(top, { recursive: true })
})

function run(task: Omit<Task, 'dir' | 'allowedRoots'>) {
  const input: Task = { dir: at('store'), allowedRoots: [top], ...task }
  const child = spawn(process.execPath, [at('dist/program.js'), JSON.stringify(input)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  programs.push(child)
  return { child, output: text(child.stdout), exited: once(child, 'exit') }
}

const stuckIn = () => commandWithDeadDirs(at('dist/checkdir-child.js'))

describe('the built program', { timeout: 30_000 }, () => {
  it('has the process that looks at directories next to it', async () => {
    const { output, exited } = run({ paths: [at('good'), at('nothing'), tmpdir()] })
    expect(await exited).toEqual([0, null])
    const answers = [at('good'), 'dir_not_found', 'dir_not_allowed']
    expect(await output).toBe(`stored\n${JSON.stringify(answers)}\n`)
  })

  it('goes on with its work while directories hang, and ends by itself', async () => {
    const paths = Array.from({ length: 6 }, () => dead)
    const { output, exited } = run({ paths, options: { command: stuckIn(), limitMs: 3000 } })
    expect(await exited).toEqual([0, null])
    const answers = paths.map(() => 'dir_not_responding')
    expect(await output).toBe(`stored\n${JSON.stringify(answers)}\n`)
    const stuck = await stuckOn(dead)
    expect(stuck).toHaveLength(6)
    await vi.waitFor(() => expect(stuck.filter(isAlive)).toEqual([]))
  })

  it('takes them along when it is killed', async () => {
    const before = await stuckOn(dead)
    const options = { command: stuckIn(), limitMs: 60_000 }
    const { child, exited } = run({ paths: [dead, dead], options })
    const stuck = await vi.waitFor(async () => {
      const now = (await stuckOn(dead)).filter((pid) => !before.includes(pid))
      expect(now).toHaveLength(2)
      return now
    }, 10_000)
    expect(stuck.every(isAlive)).toBe(true)
    child.kill('SIGKILL')
    await exited
    await vi.waitFor(() => expect(stuck.filter(isAlive)).toEqual([]), 5000)
  })

  it('ends also when such a process cannot be killed', async () => {
    const options = { command: deafCommand(at('pid')), limitMs: 2000 }
    const { output, exited } = run({ paths: [at('good')], options, immortal: true })
    expect(await exited).toEqual([0, null])
    expect(await output).toContain('dir_not_responding')
    const pid = await pidIn(at('pid'))
    expect(isAlive(pid)).toBe(true)
    await endProcess(pid, top)
  })
})
