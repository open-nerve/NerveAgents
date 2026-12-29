import { randomUUID } from 'node:crypto'
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readdir,
  stat,
  readFile,
  symlink,
  link,
  chmod,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { serviceLog } from '../../src/service/logging.js'
import { logs } from '../../src/cli/logs.js'

let home: string
const io = () => ({ stdout: vi.fn<(s: string) => void>(), stderr: vi.fn<(s: string) => void>() })
const file = (n = 0) => join(home, n ? 'edge.log.' + n : 'edge.log')
const lines = (n = 0) => readFile(file(n), 'utf8')

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'nerveagents-log-'))
  vi.stubEnv('NERVEAGENTS_HOME', home)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true })
})

it('rotates at ten MiB in bytes on restart, keeping five files including the current one', async () => {
  const size = 10 * 1024 * 1024
  const message = 'started'
  const entry = JSON.stringify({ time: new Date().toISOString(), level: 'info', message }) + '\n'
  await writeFile(file(), Buffer.alloc(size - Buffer.byteLength(entry) - 1, 0x20))
  const first = serviceLog(home, () => {})
  first.log.info(message)
  expect((await stat(file())).size).toBe(size)
  expect((await stat(file())).mode & 0o777).toBe(0o600)
  for (let index = 1; index <= 6; index++) {
    const { log } = serviceLog(home, () => {})
    log.info(message, { count: index })
    expect((await stat(file(1))).size).toBe(size)
    expect(await lines()).toContain('"count":' + index)
    if (index !== 6) {
      const text = await lines()
      await writeFile(file(), text + ' '.repeat(size - Buffer.byteLength(text)))
    }
  }
  expect((await readdir(home)).sort()).toEqual([
    'edge.log',
    'edge.log.1',
    'edge.log.2',
    'edge.log.3',
    'edge.log.4',
  ])
  expect((await lines(4)).startsWith('{')).toBe(true)
  expect((await lines(4)).slice(0, 180)).toContain('"count":2')
})

it('filters unexpected fields on both outputs and retains recent storage errors', async () => {
  const x = io()
  const { log, diagnostics } = serviceLog(home, x.stderr)
  const secret = randomUUID()
  log.info('started', {
    text: secret,
    password: secret,
    credential: secret,
    command: secret,
    path: home,
  })
  log.warn('record not stored', { code: 'spool_full' })
  expect(diagnostics().storageIssue).toBe('spool_full')
  log.error('a step has failed', { code: 'storage_error' })
  log.warn('adapter exited', { code: 'adapter_exited' })
  expect(diagnostics().storageIssue).toBe('storage_error')
  expect(diagnostics().lastError).toContain('adapter exited')
  const data = await lines()
  expect(data.includes(secret)).toBe(false)
  expect(data.includes(home)).toBe(false)
  expect(x.stderr.mock.calls.flat().join('') === data).toBe(true)
  const y = io()
  expect(await logs(y)).toBe(0)
  expect(y.stdout.mock.calls.flat().join('') === data).toBe(true)
})

it('logs shows the last 100 complete entries, across rolls, skipping a torn tail', async () => {
  const x = io()
  expect(await logs(x)).toBe(0)
  expect(x.stdout).toHaveBeenCalledWith(expect.stringMatching(/no log/i))
  const { log } = serviceLog(home, () => {})
  for (let index = 1; index <= 105; index++) log.info('started', { count: index })
  const y = io()
  await writeFile(file(1), await lines())
  await writeFile(file(), '{"not-a-log":')
  serviceLog(home, () => {}).log.info('started', { count: 106 })
  expect(await logs(y)).toBe(0)
  const entries = y.stdout.mock.calls
    .flat()
    .join('')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { count: number })
  expect(entries).toHaveLength(100)
  expect(entries[0]?.count).toBe(7)
  expect(entries.at(-1)?.count).toBe(106)
})

it.each([false, true])(
  'reads all 100 long entries in one file before older logs (rotated: %s)',
  async (rotated) => {
    const time = new Date().toISOString()
    const entry = (count: number, message: string) =>
      JSON.stringify({ time, level: 'info', message, count }) + '\n'
    const expected = Array.from({ length: 100 }, (_, i) => i + 1)
    const current = expected.map((count) => entry(count, 'a'.repeat(8000))).join('')
    await writeFile(file(), current)
    if (rotated) await writeFile(file(1), entry(0, 'old').repeat(100))
    const output = io()
    expect(await logs(output)).toBe(0)
    const counts = output.stdout.mock.calls
      .flat()
      .join('')
      .trimEnd()
      .split('\n')
      .map((line) => (JSON.parse(line) as { count: number }).count)
    expect(counts).toHaveLength(100)
    expect(counts).toEqual(expected)
  },
)

it.each(['directory', 'link', 'hard link'])(
  'does not follow a %s, spill errors into the log, or keep reporting the same fault',
  async (kind) => {
    const elsewhere = join(home, 'elsewhere')
    await writeFile(elsewhere, 'keep')
    await chmod(elsewhere, 0o644)
    if (kind === 'directory') await mkdir(file())
    else if (kind === 'link') await symlink(elsewhere, file())
    else await link(elsewhere, file())
    const x = io()
    const { log, diagnostics } = serviceLog(home, x.stderr)
    log.info('started')
    log.info('started')
    expect(diagnostics().logError).toBe(true)
    expect(x.stderr).toHaveBeenCalledTimes(3)
    expect(x.stderr.mock.calls.flat().join('').includes(home)).toBe(false)
    const y = io()
    expect(await logs(y)).not.toBe(0)
    expect(y.stdout).not.toHaveBeenCalled()
    expect(y.stderr.mock.calls.flat().join('').includes(home)).toBe(false)
    expect(await readFile(elsewhere, 'utf8')).toBe('keep')
    expect((await stat(elsewhere)).mode & 0o777).toBe(0o644)
    await rm(file(), { recursive: true })
    log.info('started')
    expect(diagnostics().logError).toBeFalsy()
  },
)
