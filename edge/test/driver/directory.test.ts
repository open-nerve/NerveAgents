import { spawn } from 'node:child_process'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { startAdapter } from '../../src/driver/acp/adapter-process.js'
import { cleanup, fake } from './helpers.js'

// A synchronous spawn must never wait for chdir on a remote file system.
vi.mock('node:child_process', { spy: true })
afterEach(async () => {
  vi.clearAllMocks()
  await cleanup()
})

it('lets only the new process enter the project and passes names and arguments literally', async () => {
  const f = await fake()
  const special = 'a\' " $HOME `pwd` ; (路径)\n'
  const cwd = join(f.dir, special)
  await mkdir(cwd)
  const program = "require('node:fs').writeFileSync('received',process.argv[1])"
  const adapter = startAdapter({
    command: [process.execPath, '-e', program, special],
    cwd,
    env: {},
  })
  try {
    expect(await adapter.exited).toBe('code 0')
    expect(await readFile(join(cwd, 'received'), 'utf8')).toBe(special)
    const options = vi.mocked(spawn).mock.calls.at(-1)?.[2]
    expect(options?.cwd).toBe('/')
    expect(options?.detached).toBe(true)
  } finally {
    await adapter.stop()
  }
})

it('never runs the adapter in a fallback directory after the project disappears', async () => {
  const f = await fake()
  const cwd = join(f.dir, 'lost')
  await mkdir(cwd)
  await rm(cwd, { recursive: true })
  const flag = join(f.dir, 'started')
  const adapter = startAdapter({
    command: [
      process.execPath,
      '-e',
      "require('node:fs').writeFileSync(process.argv[1],'started')",
      flag,
    ],
    cwd,
    env: {},
  })
  try {
    expect(await adapter.exited).not.toBe('code 0')
    await expect(readFile(flag)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await adapter.stop()
  }
})
