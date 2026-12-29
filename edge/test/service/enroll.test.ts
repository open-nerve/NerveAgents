import { randomUUID } from 'node:crypto'
import * as storage from '../../src/store/files.js'
import { once } from 'node:events'
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../../src/config/config.js'
import { registerMachine } from '../../src/cli/enroll.js'
import { cleanup, fake, profileOf } from '../driver/helpers.js'
import type { Scenario } from '../fake-agent/scenario.js'

let home: string
const code = '-' + randomUUID()
const credential = randomUUID()
const machineId = randomUUID()
const options = { server: 'https://center.invalid', code, insecure: false }
const prepare = vi.fn(async () => {})
let url: string
let respond: (res: ServerResponse) => void
const hits: { method?: string; path?: string; body: Record<string, unknown> }[] = []
const center = createServer(async (req, res) => {
  let data = ''
  for await (const chunk of req) data += chunk
  hits.push({ method: req.method ?? '', path: req.url ?? '', body: JSON.parse(data || '{}') })
  respond(res)
})
const success = (res: ServerResponse) => {
  res.writeHead(201, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ machineId, credential }))
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'na-enroll-'))
  hits.splice(0)
  prepare.mockClear()
  respond = success
  center.listen(0, '127.0.0.1')
  await once(center, 'listening')
  const bound = center.address()
  if (!bound || typeof bound === 'string') throw Error('no test port')
  url = 'http://127.0.0.1:' + bound.port + '/groups/test'
})

afterEach(async () => {
  center.closeAllConnections()
  await new Promise<void>((done) => center.close(() => done()))
  await cleanup()
  await rm(home, { recursive: true, force: true })
})

async function run(scenario: Scenario = {}, server = url + '/', insecure = true) {
  const profile = profileOf(await fake(scenario))
  return registerMachine(home, { code, server, insecure }, profile, prepare)
}

describe('enrollment', { timeout: 15000 }, () => {
  it('checks Codex and stages the program before redeeming the code under the base path', async () => {
    let prepared = false
    respond = (res) => {
      prepared = prepare.mock.calls.length === 1
      success(res)
    }
    await run()
    expect(prepared).toBe(true)
    expect(hits).toHaveLength(1)
    expect(hits[0]?.path).toBe('/groups/test/api/edge/enroll')
    expect(hits[0]?.method).toBe('POST')
    const body = hits[0]!.body
    expect(Object.keys(body).sort()).toEqual(['arch', 'code', 'hostname', 'platform'])
    expect(body.code === code && !!body.hostname && body.platform === 'linux').toBe(true)
    const config = await loadConfig(home)
    expect(config.credential === credential && config.machineId === machineId).toBe(true)
    expect(config.serverUrl).toBe(url)
    expect(config.insecure).toBe(true)
    expect(config.codex.cliPath?.startsWith('/')).toBe(true)
    expect((await readFile(join(home, 'config.json'), 'utf8')).includes(credential)).toBe(false)
    for (const file of ['credential', 'config.json']) {
      expect((await stat(join(home, file))).mode & 0o777).toBe(0o600)
    }
    await run().then(
      () => {
        throw Error('unexpected replacement')
      },
      (e) => {
        expect(e.message).toMatch(/already enrolled/)
      },
    )
    expect(hits).toHaveLength(1)
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['http://127.0.0.1', false],
    ['http://127.0.0.1/#x', true],
    ['https://center.invalid/?key', false],
    ['ftp://center.invalid/', true],
    ['https://user@localhost', false],
    ['not an address', false],
  ] as const)(
    'rejects malformed or unapproved server %s without installing',
    async (server, insecure) => {
      await expect(run({}, server, insecure)).rejects.toThrow(/server|HTTPS/)
      expect(prepare).not.toHaveBeenCalled()
    },
  )

  it.each<[Scenario, RegExp]>([
    [{ auth: { state: 'unauthenticated' } }, /sign in/i],
    [{ auth: { state: 'unknown', exitAfterStatus: true } }, /verify/i],
    [{ cliVersion: '0.1.0' }, /upgrade/i],
  ])('refuses unavailable Codex before using the code', async (scenario, message) => {
    await expect(run(scenario)).rejects.toThrow(message)
    expect(prepare).not.toHaveBeenCalled()
    expect(hits).toHaveLength(0)
  })

  it('does not call the center if the CLI or the installation is missing', async () => {
    const missing = { ...profileOf(await fake()), cliPath: join(home, 'missing') }
    await expect(registerMachine(home, options, missing, prepare)).rejects.toThrow(/install Codex/i)
    prepare.mockRejectedValueOnce(new Error('cannot install'))
    await expect(run()).rejects.toThrow(/install/)
    expect(hits).toHaveLength(0)
  })

  it.each(['credential', 'config.json'])(
    'protects existing %s, even a broken symlink',
    async (name) => {
      const path = join(home, name)
      await writeFile(path, credential)
      await expect(run()).rejects.toThrow(/incomplete/i)
      expect((await readFile(path, 'utf8')) === credential).toBe(true)
      await rm(path)
      await symlink(join(home, 'missing'), path)
      await expect(run()).rejects.toThrow(/incomplete/i)
      expect(hits).toHaveLength(0)
    },
  )

  it.each(['expired', 'used', 'revoked', 'invalid'])(
    'explains an %s code without printing the answer',
    async (reason) => {
      respond = (res) => {
        res
          .writeHead(400)
          .end(JSON.stringify({ error: { code: 'enroll_code_' + reason, message: credential } }))
      }
      await expect(run()).rejects.toThrow(new RegExp(reason))
      expect(hits).toHaveLength(1)
    },
  )

  it.each(['redirect', 'dropped', 'invalid', 'overlong', 'busy', 'broken'])(
    'does not follow or retry %s and keeps secrets out of errors',
    async (reason) => {
      respond = (res) => {
        switch (reason) {
          case 'redirect':
            res.writeHead(307, { Location: url + '/moved' }).end()
            break
          case 'dropped':
            res.destroy()
            break
          case 'invalid':
            res.writeHead(201).end(JSON.stringify({ machineId: '../x', credential }))
            break
          case 'overlong':
            res
              .writeHead(201)
              .end(JSON.stringify({ machineId, credential: credential.repeat(3000) }))
            break
          case 'busy':
            res.writeHead(503).end(credential)
            break
          case 'broken':
            res.writeHead(201).end(code)
            break
        }
      }
      const message = await run().then(
        () => '',
        (e: Error) => e.message,
      )
      expect(message.includes(code) || message.includes(credential) || message.includes(home)).toBe(
        false,
      )
      expect(message).toMatch(/check.*machine/i)
      expect(hits).toHaveLength(1)
      await expect(stat(join(home, 'credential'))).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )

  it('detects an interrupted commit, finishes the same enrollment without posting again', async () => {
    const dir = join(home, '.enroll')
    await mkdir(dir, { mode: 0o700 })
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({ serverUrl: url, insecure: true, machineId }),
      { mode: 0o600 },
    )
    await writeFile(join(dir, 'credential'), credential, { mode: 0o600 })
    await link(join(dir, 'credential'), join(home, 'credential'))
    await expect(run({}, url + '/other')).rejects.toThrow(/incomplete/i)
    await run()
    expect((await loadConfig(home)).credential === credential).toBe(true)
    expect(hits).toHaveLength(0)
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not install even one half when recovery would collide with a different local machine', async () => {
    const dir = join(home, '.enroll')
    await mkdir(dir, { mode: 0o700 })
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({ serverUrl: url, insecure: true, machineId }),
      { mode: 0o600 },
    )
    await writeFile(join(dir, 'credential'), credential, { mode: 0o600 })
    await writeFile(join(home, 'config.json'), '{}')
    await expect(run()).rejects.toThrow(/incomplete/i)
    await expect(stat(join(home, 'credential'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(hits).toHaveLength(0)
  })
  it('checks that a pending directory belongs to this installation before resuming', async () => {
    const dir = join(home, '.enroll')
    await mkdir(dir, { mode: 0o700 })
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({ serverUrl: url, insecure: true, machineId }),
      { mode: 0o600 },
    )
    await writeFile(join(dir, 'credential'), credential, { mode: 0o600 })
    prepare.mockRejectedValueOnce(new Error('foreign directory'))
    await expect(run()).rejects.toThrow(/foreign directory/)
    expect(hits).toHaveLength(0)
    await expect(stat(join(home, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['config.json', 'credential'])(
    'can retry when writing %s fails after issuing the credential',
    async (name) => {
      const write = storage.writeWhole
      const spy = vi.spyOn(storage, 'writeWhole').mockImplementation(async (path, text) => {
        if (path.endsWith('/' + name)) throw Error('disk full')
        await write(path, text)
      })
      try {
        await expect(run()).rejects.toThrow(/retry the same installation/)
      } finally {
        spy.mockRestore()
      }
      expect(hits).toHaveLength(1)
      expect((await stat(join(home, '.enroll', 'receipt'))).mode & 0o777).toBe(0o600)
      await expect(run({}, url + '/different')).rejects.toThrow(/incomplete/i)
      await run()
      const active = await loadConfig(home)
      expect(active.credential === credential && active.machineId === machineId).toBe(true)
      expect(hits).toHaveLength(1)
      await expect(stat(join(home, '.enroll'))).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )
  it('directs the owner to remove an incomplete machine when even the receipt could not be saved', async () => {
    const spy = vi.spyOn(storage, 'writeWhole').mockRejectedValueOnce(new Error('disk full'))
    try {
      await expect(run()).rejects.toThrow(/remove.*new code/i)
    } finally {
      spy.mockRestore()
    }
    await expect(run()).rejects.toThrow(/remove.*new code/i)
    expect(hits).toHaveLength(1)
  })

  it.each(['receipt', 'credential', 'config.json', 'all'])(
    'recognizes a complete enrollment after cleanup lost %s',
    async (name) => {
      await run()
      const dir = join(home, '.enroll')
      await mkdir(dir, { mode: 0o700 })
      const config = await loadConfig(home)
      for (const part of ['credential', 'config.json']) {
        if (name !== part && name !== 'all') await link(join(home, part), join(dir, part))
      }
      if (name !== 'receipt' && name !== 'all')
        await writeFile(
          join(dir, 'receipt'),
          JSON.stringify({
            response: { machineId, credential },
            serverUrl: url,
            insecure: true,
            cliPath: config.codex.cliPath,
          }),
          { mode: 0o600 },
        )
      await run()
      expect(hits).toHaveLength(1)
      expect((await loadConfig(home)).credential === credential).toBe(true)
      await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )
})
