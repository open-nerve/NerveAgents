import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAcpDriver } from '../../src/driver/acp/acp-driver.js'
import { toSessionOptions } from '../../src/driver/acp/options.js'
import type { Scenario, Step } from '../fake-agent/scenario.js'
import {
  cleanup,
  expectNoAdapters,
  fake,
  methodsSeen,
  open,
  openOn,
  profileOf,
  reader,
  type Fake,
} from './helpers.js'

afterEach(cleanup)

const choices = (name: string, values: string[]) =>
  values.map((value) => ({ value, label: value, description: `${name}: ${value}` }))
const model = (current: string) => ({
  current,
  choices: choices('Model', ['fake-large', 'fake-small']),
})
const effort = (current: string) => ({
  current,
  choices: choices('Effort', ['low', 'medium', 'high']),
})
const mode = (current: string) => ({
  current,
  choices: choices('Permissions', ['read-only', 'agent', 'full-access']),
})
const defaults = { model: model('fake-large'), effort: effort('medium'), mode: mode('agent') }
const linked: Scenario = {
  linkedReset: { when: { option: 'fake-model', value: 'fake-small' }, drop: 'fake-effort' },
}

/** 假 agent 收到的设置请求，按顺序 */
const settings = async (f: Fake) =>
  (await f.log())
    .filter((e) => e.method === 'session/set_config_option')
    .map((e) => (e.params as { configId: string; value: string }).configId)

describe('toSessionOptions', () => {
  const select = (category: string, extra: object = {}) => ({
    id: category,
    name: 'whatever',
    category,
    type: 'select',
    currentValue: 'a',
    options: [{ value: 'a', name: 'A' }],
    ...extra,
  })
  const only = { current: 'a', choices: [{ value: 'a', label: 'A' }] }
  const none = { model: null, effort: null, mode: null }

  it('goes by category, flattens groups and takes the first of each', () => {
    const grouped = [
      { group: 'g', name: 'G', options: [{ value: 'a', name: 'A', description: '' }] },
      { group: 'h', name: 'H', options: [{ value: 'b', name: 'B', description: 'bee' }] },
    ]
    expect(
      toSessionOptions([
        select('collaboration'),
        select('model', { options: grouped }),
        select('model', { currentValue: 'second' }),
        select('thought_level'),
      ]),
    ).toEqual({
      model: {
        current: 'a',
        choices: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B', description: 'bee' },
        ],
      },
      effort: only,
      mode: null,
    })
  })

  it.each([undefined, null, 'x', 1, {}, [null, 'x', 1, [], {}]])('takes %j as nothing', (raw) => {
    expect(toSessionOptions(raw)).toEqual(none)
  })

  it('ignores what is not a select, and bad fields', () => {
    expect(
      toSessionOptions([
        select('model', { type: 'boolean', currentValue: true }),
        select('thought_level', { currentValue: '' }),
        select('mode', { options: 'x' }),
        select('mode', { id: 3 }),
      ]),
    ).toEqual(none)
    const messy = [
      null,
      { value: 3, name: 'n' },
      { value: '', name: 'empty' },
      { value: 'a', name: 'A', description: 7 },
      { value: 'b' },
      { options: [null, { options: [] }] },
    ]
    expect(toSessionOptions([select('mode', { options: messy })]).mode).toEqual({
      current: 'a',
      choices: [
        { value: 'a', label: 'A' },
        { value: 'b', label: 'b' },
      ],
    })
  })
})

describe('listOptions', { timeout: 20_000 }, () => {
  it('reads the options without creating a session', async () => {
    const f = await fake()
    expect(await createAcpDriver(profileOf(f)).listOptions(f.dir)).toEqual(defaults)
    expect(await methodsSeen(f)).toEqual(['initialize', 'session/options'])
    expect((await f.log())[1]?.params).toEqual({ cwd: f.dir })
    expect(await readdir(join(f.env.FAKE_AGENT_STATE!, 'sessions'))).toEqual([])
    await expectNoAdapters(f)
  })

  it.each<[string, Scenario, string, RegExp]>([
    ['exits', { startup: 'exit' }, 'adapter_exited', /code 1/],
    ['refuses', { errors: { options: { message: 'a@b.example' } } }, 'internal', /: …$/],
  ])('fails when the adapter %s', async (_name, scenario, code, message) => {
    const f = await fake(scenario)
    await expect(createAcpDriver(profileOf(f)).listOptions(f.dir)).rejects.toMatchObject({
      code,
      message: expect.stringMatching(message),
    })
    await expectNoAdapters(f)
  })

  it('lets no other error out when the directory is nonsense', async () => {
    const f = await fake()
    await expect(createAcpDriver(profileOf(f)).listOptions('\0')).rejects.toMatchObject({
      name: 'EdgeError',
      code: 'adapter_exited',
    })
  })
})

describe('setting an option', { timeout: 20_000 }, () => {
  it('returns the whole new set; a linked option that goes away is null', async () => {
    const { f, session } = await open(linked)
    expect(session.options).toEqual(defaults)
    const changed = { model: model('fake-small'), effort: null, mode: mode('agent') }
    expect(await session.setOption('model', 'fake-small')).toEqual(changed)
    expect(session.options).toEqual(changed)
    await expect(session.setOption('effort', 'low')).rejects.toMatchObject({
      code: 'option_invalid',
      option: 'effort',
      available: changed,
    })
    expect(await settings(f)).toEqual(['fake-model'])
  })

  it('says which option was refused', async () => {
    const { session } = await open()
    await expect(session.setOption('mode', 'nothing')).rejects.toMatchObject({
      code: 'option_invalid',
      option: 'mode',
      available: defaults,
    })
  })

  it('passes other errors on as internal, with the agent text', async () => {
    const { session } = await open({ errors: { setOption: { message: 'x', details: 'y' } } })
    await expect(session.setOption('mode', 'read-only')).rejects.toMatchObject({
      code: 'internal',
      message: 'Internal error: x: y',
    })
  })

  it('refuses once the session is closed', async () => {
    const { session } = await open()
    await session.close()
    await expect(session.setOption('mode', 'read-only')).rejects.toMatchObject({
      code: 'adapter_exited',
    })
  })

  it('reports each change of the set once, whoever made it', async () => {
    const set: Step = { do: 'set_option', option: 'fake-effort', value: 'high' }
    const { session, until } = await open({ turns: [[set, set]] })
    await session.setOption('mode', 'read-only')
    const ours = { model: model('fake-large'), effort: effort('medium'), mode: mode('read-only') }
    session.prompt('go')
    const changed = { ...ours, effort: effort('high') }
    expect(await until('turn_end')).toEqual([
      { type: 'options_changed', options: ours },
      { type: 'options_changed', options: changed },
      expect.objectContaining({ type: 'turn_end' }),
    ])
    expect(session.options).toEqual(changed)
  })

  it('gives up on a change that is never answered, and leaves the adapter alone', async () => {
    const f = await fake({ silentOn: 'setOption' })
    const driver = createAcpDriver(profileOf(f), { responseTimeoutMs: 3000 })
    const session = await driver.open({ cwd: f.dir })
    try {
      await expect(session.setOption('mode', 'read-only')).rejects.toMatchObject({
        code: 'internal',
      })
      session.prompt('go')
      expect((await reader(session).until('turn_end')).at(-1)).toMatchObject({
        reason: 'completed',
      })
    } finally {
      await session.close()
    }
  })
})

describe('an answer that comes after the limit', { timeout: 20_000 }, () => {
  async function late() {
    const f = await fake({ holdSetOption: 'read-only' })
    const driver = createAcpDriver(profileOf(f), { responseTimeoutMs: 3000 })
    const session = await driver.open({ cwd: f.dir })
    await expect(session.setOption('mode', 'read-only')).rejects.toMatchObject({
      code: 'internal',
    })
    return { session, ...reader(session) }
  }

  it('is announced when it changes the set', async () => {
    const { session, until } = await late()
    try {
      expect(session.options).toEqual(defaults)
      session.prompt('go')
      const changed = { ...defaults, mode: mode('read-only') }
      expect((await until('turn_end'))[0]).toEqual({ type: 'options_changed', options: changed })
      expect(session.options).toEqual(changed)
    } finally {
      await session.close()
    }
  })

  it('does not overwrite a newer change', async () => {
    const { session, until } = await late()
    try {
      const newer = await session.setOption('effort', 'high')
      expect(newer.effort?.current).toBe('high')
      // 扣着的应答这时才放出来，里面的强度还是旧的
      session.prompt('go')
      await until('turn_end')
      expect(session.options).toEqual(newer)
    } finally {
      await session.close()
    }
  })
})

describe('opening with options', { timeout: 20_000 }, () => {
  it('sets them in order, leaving out what already has that value', async () => {
    const chosen = { mode: 'read-only', effort: 'medium', model: 'fake-small' }
    const { f, session } = await open({}, { options: chosen })
    expect(session.options).toEqual({
      model: model('fake-small'),
      effort: effort('medium'),
      mode: mode('read-only'),
    })
    expect(await settings(f)).toEqual(['fake-model', 'fake-permissions'])
  })

  it.each<[string, Scenario, object, string]>([
    ['a value is refused', {}, { model: 'fake-small', effort: 'huge' }, 'effort'],
    ['an option is gone', linked, { model: 'fake-small', effort: 'low' }, 'effort'],
  ])('fails and closes the session when %s', async (_name, scenario, options, option) => {
    const f = await fake(scenario)
    await expect(openOn(f, { options })).rejects.toMatchObject({
      code: 'option_invalid',
      option,
      available: { model: model('fake-small') },
    })
    await expectNoAdapters(f)
  })

  it('skips refused options when asked, and goes on', async () => {
    const options = { model: 'gone', effort: 'huge', mode: 'read-only' }
    const { f, session } = await open({}, { options, skipRefusedOptions: true })
    expect(session.options).toEqual({ ...defaults, mode: mode('read-only') })
    expect(await settings(f)).toEqual(['fake-model', 'fake-effort', 'fake-permissions'])
  })

  it('does not skip other errors', async () => {
    const f = await fake({ errors: { setOption: { message: 'broken' } } })
    const input = { options: { model: 'fake-small' }, skipRefusedOptions: true }
    await expect(openOn(f, input)).rejects.toMatchObject({
      code: 'internal',
      message: 'Internal error: broken',
    })
    await expectNoAdapters(f)
  })
})
