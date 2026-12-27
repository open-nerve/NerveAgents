import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAcpDriver } from '../../src/driver/acp/acp-driver.js'
import type { Scenario } from '../fake-agent/scenario.js'
import {
  cleanup,
  expectNoAdapters,
  fake,
  methodsSeen,
  openOn,
  profileOf,
  type Fake,
} from './helpers.js'

afterEach(cleanup)

const known = { kind: 'codex', minVersion: '0.166.0', verifiedVersion: '0.179.0' }
const installed = { ...known, installed: true, version: '0.200.0' }

const detect = (f: Fake, opts?: Parameters<typeof createAcpDriver>[1]) =>
  createAcpDriver(profileOf(f), opts).detect()

async function detected(scenario: Scenario, opts?: Parameters<typeof createAcpDriver>[1]) {
  const f = await fake(scenario)
  const status = await detect(f, opts)
  await expectNoAdapters(f)
  return { f, status }
}

describe('detect', { timeout: 30_000 }, () => {
  it('waits for the pushed state and takes only the plan, not the email', async () => {
    const { f, status } = await detected({ auth: { state: 'authenticated', plan: 'ChatGPT Plus' } })
    expect(status).toEqual({ ...installed, signedIn: true, plan: 'ChatGPT Plus' })
    expect(await methodsSeen(f)).toEqual(['initialize', 'auth/status'])
    expect(JSON.stringify(status)).not.toContain('fake-user@example.com')
  })

  it('drops a plan name that holds an @', async () => {
    const auth = { state: 'authenticated', plan: 'fake-user@example.com' } as const
    expect((await detected({ auth })).status).toEqual({ ...installed, signedIn: true })
  })

  it.each([
    ['unauthenticated', false],
    ['not_required', true],
  ] as const)('reads %s as signedIn %s', async (state, signedIn) => {
    expect((await detected({ auth: { state } })).status).toEqual({ ...installed, signedIn })
  })

  it('does not wait out the limit when the adapter exits while the state is unknown', async () => {
    const auth = { state: 'unknown', exitAfterStatus: true } as const
    // 时限比这条测试的时限还长：靠等到时限是过不了的
    const { f, status } = await detected({ auth }, { signInTimeoutMs: 120_000 })
    expect(status).toEqual(installed)
    expect(await methodsSeen(f)).toEqual(['initialize', 'auth/status'])
  })

  it('takes a state pushed before the query is answered', async () => {
    const auth = { state: 'authenticated', plan: 'Fake Pro', pushFirst: true } as const
    const { status } = await detected({ auth }, { signInTimeoutMs: 120_000 })
    expect(status).toEqual({ ...installed, signedIn: true, plan: 'Fake Pro' })
  })

  it('takes a direct answer', async () => {
    const auth = { state: 'not_required', immediate: true } as const
    expect((await detected({ auth })).status).toEqual({ ...installed, signedIn: true })
  })

  it.each<[string, Scenario]>([
    ['the state stays unknown', { auth: { state: 'unknown' } }],
    ['the adapter never answers', { startup: 'hang' }],
  ])('leaves signedIn out when %s past the limit', async (_name, scenario) => {
    const { status } = await detected(scenario, { signInTimeoutMs: 1500 })
    expect(status).toEqual(installed)
  })

  it.each<[string, Scenario]>([
    ['exits', { startup: 'exit' }],
    ['speaks another protocol', { protocolVersion: 2 }],
    ['refuses the query', { errors: { authStatus: { message: 'no' } } }],
  ])('leaves signedIn out when the adapter %s', async (_name, scenario) => {
    expect((await detected(scenario)).status).toEqual(installed)
  })

  it('leaves signedIn out when the adapter cannot be started', async () => {
    const f = await fake()
    const profile = { ...profileOf(f), adapterCommand: [join(f.dir, 'missing')] }
    expect(await createAcpDriver(profile).detect()).toEqual(installed)
  })

  it('works with a newer version than verified', async () => {
    const { f, status } = await detected({ cliVersion: '9.0.0' })
    expect(status).toMatchObject({ version: '9.0.0', signedIn: true })
    expect((await openOn(f)).nativeSessionId).not.toBe('')
  })

  it('goes on without a version it cannot read', async () => {
    const { f, status } = await detected({ cliVersion: 'unreadable' })
    expect(status).toEqual({ ...known, installed: true, signedIn: true, plan: 'Fake account' })
    expect((await openOn(f)).nativeSessionId).not.toBe('')
  })

  it('reports a missing CLI, and nothing starts the adapter', async () => {
    const f = await fake()
    const profile = { ...profileOf(f), cliPath: join(f.dir, 'missing') }
    const driver = createAcpDriver(profile)
    expect(await driver.detect()).toEqual({ ...known, installed: false })
    for (const call of [() => driver.open({ cwd: f.dir }), () => driver.listOptions(f.dir)]) {
      await expect(call()).rejects.toMatchObject({ code: 'agent_not_installed' })
    }
    expect(await f.log()).toEqual([])
  })

  it('reports a version that is too old, and nothing starts the adapter', async () => {
    const f = await fake({ cliVersion: '0.165.9' })
    const driver = createAcpDriver(profileOf(f))
    expect(await driver.detect()).toEqual({ ...known, installed: true, version: '0.165.9' })
    for (const call of [() => driver.open({ cwd: f.dir }), () => driver.listOptions(f.dir)]) {
      await expect(call()).rejects.toMatchObject({
        code: 'agent_version_too_old',
        message: expect.stringContaining('0.166.0'),
      })
    }
    expect(await f.log()).toEqual([])
  })

  it('reports signed out, and open says the same', async () => {
    const { f, status } = await detected({ auth: { state: 'unauthenticated' } })
    expect(status).toEqual({ ...installed, signedIn: false })
    await expect(openOn(f)).rejects.toMatchObject({ code: 'agent_not_signed_in' })
    await expectNoAdapters(f)
  })
})
