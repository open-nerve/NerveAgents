import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  acquireLock,
  AlreadyRunningError,
  exchangeLocks,
  isRunning,
} from '../../src/service/lock.js'

it('locks the installation before it exists and never creates a lock file', async ({
  onTestFinished,
}) => {
  const top = await mkdtemp(join(tmpdir(), 'nerveagents-lock-'))
  onTestFinished(() => rm(top, { recursive: true }))
  const home = join(top, 'home')
  expect(await isRunning(home)).toBe(false)
  const unlock = await acquireLock(home)
  onTestFinished(unlock)
  expect(await isRunning(home)).toBe(true)
  await expect(acquireLock(home)).rejects.toBeInstanceOf(AlreadyRunningError)
  // 管理命令可以在程序运行期间执行。两个管理命令不能同时执行。
  const release = await acquireLock(home, 'manage')
  onTestFinished(release)
  await expect(acquireLock(home, 'manage')).rejects.toBeInstanceOf(AlreadyRunningError)
  await unlock()
  expect(await isRunning(home)).toBe(false)
  await (
    await acquireLock(home)
  )()
  await release()
  await (
    await acquireLock(home, 'manage')
  )()
})

it('a path alias cannot run twice, an unrelated test home can', async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), 'nerveagents-lock-'))
  onTestFinished(() => rm(home, { recursive: true }))
  const alias = join(home, 'alias')
  await symlink(home, alias)
  onTestFinished(await acquireLock(home))
  await expect(acquireLock(alias)).rejects.toThrow(/already running/)
  await (
    await acquireLock(join(home, 'other'))
  )()
})

it.each(['run', 'manage'] as const)(
  'uses the same %s lock for the same installation even when HOME differs',
  async (purpose) => {
    // 本机可能已有别的安装在运行。使用不属于真实用户的编号，避免抢它的锁。
    const marker = vi.spyOn(process, 'getuid').mockReturnValue(-process.pid)
    onTestFinished(() => {
      marker.mockRestore()
      vi.unstubAllEnvs()
    })
    const top = await mkdtemp(join(tmpdir(), 'nerveagents-home-'))
    onTestFinished(() => rm(top, { recursive: true }))
    const a = join(top, 'a')
    const b = join(top, 'b')
    const first = join(a, '.nerveagents')
    const second = join(b, '.nerveagents')
    await mkdir(first, { recursive: true })
    await mkdir(second, { recursive: true })
    vi.stubEnv('HOME', a)
    expect(homedir()).toBe(a)
    const release = await acquireLock(first, purpose)
    onTestFinished(release)
    vi.stubEnv('HOME', b)
    expect(homedir()).toBe(b)
    if (purpose === 'run') expect(await isRunning(first)).toBe(true)
    // 显式指回 A 的目录，或试图以 B 为同一用户的另一个默认目录，都必须拒绝。
    await expect(acquireLock(first, purpose)).rejects.toBeInstanceOf(AlreadyRunningError)
    await expect(acquireLock(second, purpose)).rejects.toBeInstanceOf(AlreadyRunningError)
    // 第二把锁冲突后，要把刚拿的第一把也释放。
    vi.stubEnv('HOME', a)
    const releaseOther = await acquireLock(second, purpose)
    await releaseOther()
    await release()
    vi.stubEnv('HOME', b)
    const restart = await acquireLock(second, purpose)
    await restart()
  },
)

it('换目录的子进程继承运行和维护锁，服务进程先退出也不能发生第二次交换', async ({
  onTestFinished,
}) => {
  const home = await mkdtemp(join(tmpdir(), 'na-lock-child-'))
  onTestFinished(() => rm(home, { recursive: true }))
  const run = await acquireLock(home)
  const manage = await acquireLock(home, 'manage')
  onTestFinished(run)
  onTestFinished(manage)
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore', ...exchangeLocks(home)],
  })
  const finished = once(child, 'close')
  try {
    await once(child, 'spawn')
    await manage()
    await run()
    await expect(acquireLock(home)).rejects.toBeInstanceOf(AlreadyRunningError)
    await expect(acquireLock(home, 'manage')).rejects.toBeInstanceOf(AlreadyRunningError)
  } finally {
    child.stdin!.end()
    await finished
  }
  expect(await isRunning(home)).toBe(false)
})

it.each([true, false])('探测恰逢释锁时需重新确认，下一进程持锁 %s', async (restarted) => {
  const home = await mkdtemp(join(tmpdir(), 'na-lock-transition-'))
  onTestFinished(() => rm(home, { recursive: true }))
  const unlock = await acquireLock(home)
  // 同一轮事件中关闭尚未接收连接的监听器。Linux 可能回 ECONNRESET。
  const pending = isRunning(home)
  const closed = unlock()
  if (restarted) onTestFinished(await acquireLock(home))
  await closed
  await expect(pending).resolves.toBe(restarted)
})
