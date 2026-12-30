import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { machineSnapshot, writeLegacyMachine } from './upgrade-cases.js'
import { readStatus, requestIdleStop } from '../../src/service/status.js'
import { cleanup as endAgents, fake } from '../driver/helpers.js'
import { cleanup as endCenters } from '../link/helpers.js'
import {
  buildProgram,
  configOf,
  doAll,
  endPrograms,
  follow,
  NEVER,
  openDesk,
  patient,
  say,
  startProgram,
  stateDir,
  writeHome,
} from '../edge-helpers.js'

describe('the running service', { timeout: 60_000 }, () => {
  let top: string
  let cli: string
  beforeAll(async () => {
    top = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-service-')))
    cli = await buildProgram(top)
  }, 60_000)
  afterAll(() => rm(top, { recursive: true }))
  afterEach(() => doAll(endPrograms, endCenters, endAgents))

  function command(home: string, name: 'status' | 'logs') {
    return follow(
      spawn(process.execPath, [cli, name], {
        env: { ...process.env, NERVEAGENTS_HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    )
  }

  it('flushes large piped logs before exiting', async () => {
    const home = await mkdtemp(join(top, 'logs-'))
    const chunk = (
      JSON.stringify({ time: new Date().toISOString(), level: 'info', message: 'a'.repeat(8000) }) +
      '\n'
    ).repeat(20)
    for (let n = 0; n < 5; n++) await writeFile(join(home, n ? 'edge.log.' + n : 'edge.log'), chunk)
    const reader = command(home, 'logs')
    expect(await reader.exited).toEqual([0, null])
    expect(reader.stdout().length).toBe(chunk.length * 5)
  })

  it('names the unreadable file in status even when startup failed', async () => {
    const f = await fake({})
    const desk = await openDesk()
    const config = configOf(f, desk.url)
    await writeHome(config)
    const { home } = config
    await symlink('credential', join(home, 'missing'))
    await rm(join(home, 'credential'))
    await symlink('missing', join(home, 'credential'))
    const program = startProgram(cli, home)
    expect(await program.exited).toEqual([2, null])
    const reader = command(home, 'status')
    expect(await reader.exited).toEqual([1, null])
    expect(reader.stdout()).toMatch(/not running[\s\S]+credential.*ELOOP/)
    expect(reader.stdout().includes(home)).toBe(false)
  })

  it('holds a single lock, cleans up on a crash, and can stop while idle', async () => {
    const f = await fake({})
    const desk = await openDesk()
    const config = configOf(f, desk.url)
    await writeHome(config)
    const { home } = config
    const first = startProgram(cli, home)
    await desk.serve()
    await vi.waitFor(async () => expect((await readStatus(home))?.link).toBe('online'), patient)
    const second = startProgram(cli, home)
    expect(await second.exited).toEqual([2, null])
    expect(second.stderr()).toMatch(/already running/)
    first.child.kill('SIGKILL')
    await first.exited
    expect(await readStatus(home)).toBeUndefined()
    const again = startProgram(cli, home)
    await desk.serve()
    await vi.waitFor(async () => expect((await readStatus(home))?.link).toBe('online'), patient)
    expect(await requestIdleStop(home)).toBe('stopped')
    expect(await again.exited).toEqual([0, null])
    expect(await readStatus(home)).toBeUndefined()
  })

  it('never stops an active turn on an idle check and never logs its content', async () => {
    const text = randomUUID()
    const f = await fake({ turns: [[say('m1', text), NEVER]] })
    const desk = await openDesk()
    const config = { ...configOf(f, desk.url), credential: randomUUID() }
    await writeHome(config)
    const { home } = config
    const program = startProgram(cli, home)
    const peer = await desk.serve()
    await desk.result(desk.prompt(peer, f, { text }))
    expect(await requestIdleStop(home)).toBe('busy')
    expect((await readStatus(home))?.runningTurns).toBe(1)
    program.child.kill('SIGTERM')
    expect(await program.exited).toEqual([0, null])
    expect((await desk.recorded('turn_end')).body).toMatchObject({ reason: 'interrupted' })
    const output = (await readFile(join(home, 'edge.log'), 'utf8')) + program.stderr()
    for (const secret of [text, home, f.dir, config.credential])
      expect(output.includes(secret)).toBe(false)
  })

  it('reports the failure of a write after startup', async () => {
    const f = await fake({})
    const desk = await openDesk()
    const config = configOf(f, desk.url)
    await writeHome(config)
    const { home } = config
    const program = startProgram(cli, home)
    const peer = await desk.serve()
    const folder = stateDir(config, 'commands')
    await rm(folder, { recursive: true })
    await writeFile(folder, '')
    const id = desk.command(peer, 'check_dir', { path: f.dir })
    expect(await desk.result(id)).toMatchObject({ ok: false, error: { code: 'storage_error' } })
    expect((await readStatus(home))?.storageIssue).toBe('storage_error')
    program.child.kill('SIGTERM')
    expect(await program.exited).toEqual([0, null])
  })

  it('refuses an unsafe run directory and never prints its real path', async () => {
    const f = await fake({})
    const desk = await openDesk()
    const config = configOf(f, desk.url)
    await writeHome(config)
    await symlink(f.dir, join(config.home, 'run'))
    const program = startProgram(cli, config.home)
    expect(await program.exited).toEqual([2, null])
    expect(program.stderr()).toMatch(/status.*run/)
    expect(program.stderr().includes(f.dir)).toBe(false)
  })
  it('旧队列被单独移走时拒绝启动，不能用第 6 号写审批失效', async () => {
    const f = await fake({})
    const desk = await openDesk()
    const config = configOf(f, desk.url)
    await writeHome(config)
    const root = await writeLegacyMachine(config.home, config.machineId)
    await rename(join(root, 'spool'), join(f.dir, 'missing'))
    const before = await machineSnapshot(root)
    const program = startProgram(cli, config.home)
    expect(await program.exited).toEqual([2, null])
    expect(await machineSnapshot(root)).toEqual(before)
  })
})
