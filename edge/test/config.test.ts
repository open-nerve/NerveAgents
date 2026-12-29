import { execFileSync } from 'node:child_process'
import { chmod, link, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfigError, homeDir, loadConfig } from '../src/config/config.js'
import { cleanup, tempDir } from './store/helpers.js'

const CREDENTIAL = 'the-credential-nobody-may-see'
const minimal = { serverUrl: 'https://center.example', machineId: 'm1' }

let home: string
let written: string[]

beforeEach(async () => {
  home = await tempDir()
  await mkdir(home)
  written = []
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
    written.push(String(line))
    return true
  })
})

afterEach(async () => {
  expect(written.join('')).not.toContain(CREDENTIAL)
  await cleanup()
})

async function write(config: unknown, credential: string | null = `${CREDENTIAL}\n`) {
  const text = typeof config === 'string' ? config : JSON.stringify(config)
  await writeFile(join(home, 'config.json'), text)
  if (credential !== null) await writeFile(join(home, 'credential'), credential, { mode: 0o600 })
}

const load = async (config: unknown) => {
  await write(config)
  return loadConfig(home)
}

/** 读不了的说明 */
async function refusal(): Promise<string> {
  const error: unknown = await loadConfig(home).catch((thrown: unknown) => thrown)
  expect(error).toBeInstanceOf(ConfigError)
  const { message } = error as ConfigError
  expect(message).not.toContain(CREDENTIAL)
  return message
}

const warnings = () => written.map((line) => JSON.parse(line) as Record<string, unknown>)

describe('homeDir', () => {
  it('is NERVEAGENTS_HOME, or a directory in the home of the user', () => {
    expect(homeDir({ NERVEAGENTS_HOME: '/srv/edge' })).toBe('/srv/edge')
    expect(homeDir({})).toBe(join(homedir(), '.nerveagents'))
    expect(homeDir({ NERVEAGENTS_HOME: '' })).toBe(join(homedir(), '.nerveagents'))
  })
})

describe('loadConfig', () => {
  it('fills in the defaults', async () => {
    expect(await load(minimal)).toEqual({
      home,
      serverUrl: 'https://center.example',
      machineId: 'm1',
      credential: CREDENTIAL,
      allowedRoots: ['~'],
      insecure: false,
      idleMinutes: 10,
      codex: {},
    })
    expect(written).toEqual([])
  })

  it('takes every setting', async () => {
    const codex = { cliPath: '/opt/codex', adapterCommand: ['node', 'adapter.js'] }
    const config = await load({
      serverUrl: 'http://localhost:8080/agents/',
      machineId: 'm1',
      allowedRoots: ['~/work', '/srv'],
      insecure: true,
      idleMinutes: 0.5,
      agents: { codex },
    })
    expect(config).toEqual({
      home,
      serverUrl: 'http://localhost:8080/agents',
      machineId: 'm1',
      credential: CREDENTIAL,
      allowedRoots: ['~/work', '/srv'],
      insecure: true,
      idleMinutes: 0.5,
      codex,
    })
    expect(written).toEqual([])
  })

  it.each([
    ['https://center.example', 'https://center.example'],
    ['https://center.example///', 'https://center.example'],
    ['https://Center.example:443/a/b/', 'https://center.example/a/b'],
    ['https://center.example:8443/a%20b', 'https://center.example:8443/a%20b'],
  ])('reads the address %s', async (serverUrl, expected) => {
    expect((await load({ ...minimal, serverUrl })).serverUrl).toBe(expected)
  })

  it.each([
    ['no address', { serverUrl: undefined }, 'serverUrl'],
    ['an address that is not a text', { serverUrl: 7 }, 'serverUrl'],
    ['no URL', { serverUrl: 'center-xyz' }, 'serverUrl'],
    ['another protocol', { serverUrl: 'ftp://center-xyz' }, 'serverUrl'],
    ['another protocol, insecure', { serverUrl: 'ws://center-xyz', insecure: true }, 'serverUrl'],
    ['no encryption', { serverUrl: 'http://center-xyz' }, 'serverUrl'],
    ['a user name', { serverUrl: 'https://user-xyz@center-xyz' }, 'serverUrl'],
    ['a password', { serverUrl: 'https://:word-xyz@center-xyz' }, 'serverUrl'],
    ['a query', { serverUrl: 'https://center-xyz/?key-xyz=1' }, 'serverUrl'],
    ['a fragment', { serverUrl: 'https://center-xyz/#part-xyz' }, 'serverUrl'],
    ['no machine', { machineId: undefined }, 'machineId'],
    ['an empty machine', { machineId: '' }, 'machineId'],
    ['a machine that is a number', { machineId: 7 }, 'machineId'],
    ['a machine that is a path', { machineId: '../xyz' }, 'machineId'],
    ['a machine with a long name', { machineId: 'xyz'.repeat(22) }, 'machineId'],
    ['roots that are a text', { allowedRoots: '/xyz' }, 'allowedRoots'],
    ['a root that is a number', { allowedRoots: ['/xyz', 7] }, 'allowedRoots'],
    ['an empty root', { allowedRoots: [''] }, 'allowedRoots'],
    ['insecure as a text', { insecure: 'xyz' }, 'insecure'],
    ['no minutes', { idleMinutes: 0 }, 'idleMinutes'],
    ['more than a week', { idleMinutes: 10_081 }, 'idleMinutes'],
    ['minutes as a text', { idleMinutes: '10xyz' }, 'idleMinutes'],
    ['null', { idleMinutes: null }, 'idleMinutes'],
    ['agents as a list', { agents: ['xyz'] }, 'agents'],
    ['codex as a text', { agents: { codex: 'xyz' } }, 'agents.codex'],
    ['an empty path', { agents: { codex: { cliPath: '' } } }, 'agents.codex.cliPath'],
    [
      'a command as a text',
      { agents: { codex: { adapterCommand: 'xyz' } } },
      'agents.codex.adapterCommand',
    ],
    [
      'an empty command',
      { agents: { codex: { adapterCommand: [] } } },
      'agents.codex.adapterCommand',
    ],
  ])('refuses %s, and names the setting without its value', async (_, wrong, setting) => {
    await write({ ...minimal, ...wrong })
    const message = await refusal()
    expect(message).toMatch(new RegExp(`^config\\.json: ${setting} `))
    expect(message).not.toMatch(/xyz/)
  })

  it('takes up to a week, and names the limits', async () => {
    expect((await load({ ...minimal, idleMinutes: 10_080 })).idleMinutes).toBe(10_080)
    // JSON 里写得出无穷大
    await write(JSON.stringify({ ...minimal, idleMinutes: 7 }).replace('7', '1e999'))
    expect(await refusal()).toMatch(/greater than 0 and at most 10080$/)
  })

  it('says that an address without encryption needs the switch', async () => {
    await write({ ...minimal, serverUrl: 'http://center.example' })
    expect(await refusal()).toContain('"insecure": true')
  })

  it.each([
    ['no JSON', CREDENTIAL, 'config.json: is not valid JSON'],
    ['a list', '[]', 'config.json: is not an object'],
    ['null', 'null', 'config.json: is not an object'],
  ])('refuses a file that is %s', async (_, text, message) => {
    await write(text)
    expect(await refusal()).toBe(message)
  })

  it('names the file that is missing', async () => {
    expect(await refusal()).toBe('config.json: cannot be read (ENOENT)')
    await write(minimal, null)
    expect(await refusal()).toBe('credential: cannot be read (ENOENT)')
  })

  it('warns about unknown settings without logging arbitrary names or values', async () => {
    const privateKey = crypto.randomUUID()
    const config = await load({
      ...minimal,
      alowedRoots: ['secret-value'],
      [privateKey]: true,
      agents: { claude: { cliPath: 'secret-value' }, codex: { cliPaht: 'secret-value' } },
    })
    expect(config.allowedRoots).toEqual(['~'])
    expect(warnings()).toEqual([
      expect.objectContaining({
        level: 'warn',
        count: 4,
      }),
    ])
    expect(written.join('').includes(privateKey)).toBe(false)
    expect(written.join('')).not.toContain('secret-value')
  })
})

describe('the credential', () => {
  it.each([
    ['without a line break', CREDENTIAL],
    ['with one', `${CREDENTIAL}\n`],
    ['with that of Windows', `${CREDENTIAL}\r\n`],
  ])('is read %s', async (_, text) => {
    await write(minimal, text)
    expect((await loadConfig(home)).credential).toBe(CREDENTIAL)
  })

  it.each([
    ['is empty', '\n'],
    ['has two lines', `${CREDENTIAL}\n${CREDENTIAL}\n`],
  ])('is refused if it %s', async (_, text) => {
    await write(minimal, text)
    expect(await refusal()).toBe('credential: must be one line with the credential')
  })

  it.each(['640', '604', '620'])('is made private if others can use it: %s', async (mode) => {
    await write(minimal)
    const path = join(home, 'credential')
    await chmod(path, Number.parseInt(mode, 8))
    expect((await loadConfig(home)).credential).toBe(CREDENTIAL)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(warnings()).toEqual([expect.objectContaining({ level: 'warn', file: 'credential' })])

    written = []
    await loadConfig(home)
    expect(written).toEqual([])
  })

  it('may be a file that its owner cannot write', async () => {
    await write(minimal)
    await chmod(join(home, 'credential'), 0o400)
    await loadConfig(home)
    expect(written).toEqual([])
    await rm(join(home, 'credential'))
  })
})

describe('local files', () => {
  it.each(['config.json', 'credential'])(
    'never follows a soft or hard link at %s',
    async (name) => {
      await write(minimal)
      const outside = join(home, 'unrelated')
      await writeFile(
        outside,
        name === 'credential' ? crypto.randomUUID() : JSON.stringify(minimal),
      )
      await chmod(outside, 0o644)
      const path = join(home, name)
      for (const connect of [symlink, link]) {
        await rm(path)
        await connect(outside, path)
        const reason = await refusal()
        expect(reason).toContain(name)
        if (connect === symlink) expect(reason).toContain('ELOOP')
        expect((await stat(outside)).mode & 0o777).toBe(0o644)
      }
    },
  )
  it.each(['config.json', 'credential'])(
    'rejects a pipe at %s even when no writer has connected',
    async (name) => {
      await write(minimal)
      const path = join(home, name)
      await rm(path)
      execFileSync('mkfifo', [path])
      expect(await refusal()).toContain(name)
    },
  )
})
