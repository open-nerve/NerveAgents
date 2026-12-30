import { link, mkdtemp, mkdir, rm, symlink, writeFile, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { acquireLock } from '../../src/service/lock.js'
import {
  serveStatus,
  readStatus,
  requestIdleStop,
  type LocalStatus,
} from '../../src/service/status.js'

let home: string
const idle: LocalStatus = {
  version: '0.1.0',
  link: 'online',
  recovering: false,
  runningTurns: 0,
  waitingRecords: 0,
  damaged: { spool: 0, turns: 0, commands: 0 },
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'nerveagents-status-'))
})
afterEach(() => rm(home, { recursive: true }))

it('an unstarted program is distinct from one still starting or no longer answering', async ({
  onTestFinished,
}) => {
  expect(await readStatus(home)).toBeUndefined()
  expect(await requestIdleStop(home)).toBe('absent')
  const unlock = await acquireLock(home)
  onTestFinished(unlock)
  await expect(readStatus(home)).rejects.toThrow(/status/)
  await expect(requestIdleStop(home)).rejects.toThrow(/status/)
  const notReady = await serveStatus(
    home,
    () => undefined,
    () => {
      throw new Error('stopped before startup')
    },
  )
  await expect(readStatus(home)).rejects.toThrow(/status/)
  await expect(requestIdleStop(home)).rejects.toThrow(/status/)
  await notReady()
  const stop = await serveStatus(
    home,
    () => idle,
    () => {},
  )
  expect(await readStatus(home)).toEqual(idle)
  await stop()
  await expect(readStatus(home)).rejects.toThrow(/status/)
})

it('collects the current status on demand even with a long installation path', async ({
  onTestFinished,
}) => {
  const path = join(home, '测试目录'.repeat(14))
  await mkdir(path)
  const read = vi.fn(() => idle)
  onTestFinished(await acquireLock(path))
  onTestFinished(await serveStatus(path, read, () => {}))
  expect((await stat(join(path, 'run'))).mode & 0o777).toBe(0o700)
  expect(read).not.toHaveBeenCalled()
  expect(await readStatus(path)).toEqual(idle)
  read.mockReturnValue({ ...idle, runningTurns: 2 })
  expect((await readStatus(path))?.runningTurns).toBe(2)
  expect(read).toHaveBeenCalledTimes(2)
})

it('checks for running turns and recovery in the same operation as stopping', async ({
  onTestFinished,
}) => {
  const unlock = await acquireLock(home)
  onTestFinished(unlock)
  const read = vi.fn(() => ({ ...idle, runningTurns: 1 }))
  const stop = vi.fn(() => {
    void unlock()
  })
  onTestFinished(await serveStatus(home, read, stop))
  expect(await requestIdleStop(home)).toBe('busy')
  read.mockReturnValue({ ...idle, recovering: true })
  expect(await requestIdleStop(home)).toBe('busy')
  read.mockReturnValue({ ...idle, waitingRecords: 1 })
  expect(await requestIdleStop(home)).toBe('busy')
  expect(stop).not.toHaveBeenCalled()
  read.mockReturnValue(idle)
  expect(await requestIdleStop(home)).toBe('stopped')
  expect(stop).toHaveBeenCalledTimes(1)
})

it('never removes an unrelated file or follows a link when creating the socket', async () => {
  const elsewhere = join(home, 'other')
  const run = join(home, 'run')
  await mkdir(elsewhere)
  await symlink(elsewhere, run)
  await expect(
    serveStatus(
      home,
      () => idle,
      () => {},
    ),
  ).rejects.toThrow(/status/)
  await rm(run)
  await mkdir(run, { mode: 0o700 })
  const file = join(run, 'status.sock')
  await writeFile(file, 'keep')
  await expect(
    serveStatus(
      home,
      () => idle,
      () => {},
    ),
  ).rejects.toThrow(/status/)
  expect(await readFile(file, 'utf8')).toBe('keep')
})

it.each(['symlink', 'hardlink'])(
  'refuses a %s to a different installation socket',
  async (kind) => {
    const other = join(home, 'other')
    await mkdir(other)
    await mkdir(join(home, 'run'), { mode: 0o700 })
    const stop = vi.fn()
    const snapshot = vi.fn(() => idle)
    const close = await serveStatus(other, snapshot, stop)
    const unlock = await acquireLock(home)
    try {
      const path = join(home, 'run', 'status.sock')
      await (kind === 'symlink' ? symlink : link)(join(other, 'run', 'status.sock'), path)
      await expect(readStatus(home)).rejects.toThrow(/status/)
      await expect(requestIdleStop(home)).rejects.toThrow(/status/)
      expect(snapshot).not.toHaveBeenCalled()
      expect(stop).not.toHaveBeenCalled()
      await expect(serveStatus(home, snapshot, stop)).rejects.toThrow(/status/)
    } finally {
      await unlock()
      await close()
    }
  },
)

it('准备阶段可先响应旧版空闲停止，同一回调取消准备并释放运行锁', async ({ onTestFinished }) => {
  const unlock = await acquireLock(home)
  onTestFinished(unlock)
  const cancelled = new AbortController()
  const stop = vi.fn(() => {
    cancelled.abort()
    void unlock()
  })
  onTestFinished(await serveStatus(home, () => undefined, stop, { canStopStarting: () => true }))
  await expect(readStatus(home)).rejects.toThrow(/status/)
  expect(await requestIdleStop(home)).toBe('stopped')
  expect(stop).toHaveBeenCalledTimes(1)
  expect(cancelled.signal.aborted).toBe(true)
})
