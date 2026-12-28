// 取选项和检测：先给结果，适配器在后台收拾
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdapterConnection } from '../../src/driver/acp/connection.js'
import type { AgentDriver } from '../../src/driver/types.js'
import type { Fields, Logger } from '../../src/log.js'
import { adaptersOf, cleanup, driverOf, fake, methodsSeen, slow, type Fake } from './helpers.js'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const calls = {
  detect: (driver: AgentDriver) => driver.detect(),
  listOptions: (driver: AgentDriver, f: Fake) => driver.listOptions(f.dir),
}
const names = ['detect', 'listOptions'] as const

describe('cleaning up in the background', { timeout: 30_000 }, () => {
  it.each(names)('%s answers while the adapter is still there, close waits', async (name) => {
    const f = await fake({ linger: 'never' })
    const driver = driverOf(f)
    const answer = await calls[name](driver, f)
    expect(answer).toMatchObject(
      name === 'detect' ? { signedIn: true } : { model: { current: 'fake-large' } },
    )
    expect(await adaptersOf(f)).toHaveLength(1)
    await driver.close()
    expect(await adaptersOf(f)).toEqual([])
  })

  it.each(names)('%s lets the adapter finish what it does before it exits', async (name) => {
    const f = await fake({ linger: 500 })
    const driver = driverOf(f)
    await calls[name](driver, f)
    const saved = join(f.dir, 'saved')
    expect(existsSync(saved)).toBe(false)
    await driver.close()
    expect(existsSync(saved)).toBe(true)
    expect(await adaptersOf(f)).toEqual([])
  })

  it('closes after all of them, also those that have not answered yet', async () => {
    const f = await fake({ linger: 'never', auth: { state: 'unknown' } })
    const driver = driverOf(f, { signInTimeoutMs: 1500 })
    await Promise.all([driver.listOptions(f.dir), driver.listOptions(f.dir)])
    const late = driver.detect()
    // 第三个适配器已经在回答了
    await vi.waitFor(async () => expect(await methodsSeen(f)).toContain('auth/status'), slow)
    await driver.close()
    expect(await adaptersOf(f)).toEqual([])
    expect(new Set((await f.log()).map(({ pid }) => pid)).size).toBe(3)
    expect(await late).toMatchObject({ installed: true })
  })

  it.each(names)('closes after a %s that has not answered yet', async (name) => {
    const f = await fake({ startup: 'hang' })
    const driver = driverOf(f, { signInTimeoutMs: 1500, responseTimeoutMs: 1500 })
    const answer = calls[name](driver, f).catch((error: unknown) => error)
    await vi.waitFor(async () => expect(await adaptersOf(f)).toHaveLength(1), slow)
    await driver.close()
    expect(await adaptersOf(f)).toEqual([])
    expect(await answer).toMatchObject(
      name === 'detect' ? { installed: true } : { code: 'adapter_exited' },
    )
  })

  it('has nothing to wait for without work, and works on afterwards', async () => {
    const f = await fake()
    const driver = driverOf(f)
    await driver.close()
    expect(await driver.detect()).toMatchObject({ signedIn: true })
    await Promise.all([driver.close(), driver.close()])
    expect(await adaptersOf(f)).toEqual([])
  })

  it.each(names)('logs a cleanup that fails, and %s has its answer', async (name) => {
    const logs: { message: string; fields: Fields | undefined }[] = []
    const write = (message: string, fields?: Fields) => void logs.push({ message, fields })
    const log: Logger = { info: write, warn: write, error: write }
    const { close } = AdapterConnection.prototype
    vi.spyOn(AdapterConnection.prototype, 'close').mockImplementation(async function (
      this: AdapterConnection,
    ) {
      await close.call(this)
      throw Object.assign(new Error('cannot read /home/someone'), { code: 'EMFILE' })
    })
    const f = await fake()
    const driver = driverOf(f, { log })
    expect(await calls[name](driver, f)).toBeTruthy()
    await driver.close()
    expect(logs).toEqual([
      { message: 'adapter cleanup failed', fields: { agent: 'codex', reason: 'EMFILE' } },
    ])
  })
})
