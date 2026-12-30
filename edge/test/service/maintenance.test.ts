import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { uninstall } from '../../src/cli/uninstall.js'
import { upgrade } from '../../src/cli/upgrade.js'
import {
  installationId,
  installInitial,
  verifyHome,
  withMaintenance,
} from '../../src/service/installation.js'
import { unitMarker, unitPath, UNIT } from '../../src/service/systemd.js'
import * as systemd from '../../src/service/systemd.js'
import * as storage from '../../src/store/files.js'
import { acquireLock, isRunning } from '../../src/service/lock.js'

const { stop, status } = vi.hoisted(() => ({ stop: vi.fn(), status: vi.fn() }))
vi.mock('../../src/service/status.js', () => ({ requestIdleStop: stop, readStatus: status }))

let root: string, home: string, source: string, other: string, output: string, credential: string
const io = {
  stdout: (s: string) => {
    output += s
  },
  stderr: (s: string) => {
    output += s
  },
}
const center = 'https://center.example/sub/path'
const current = () => readlink(join(home, 'current'))
const version = async () => (await readFile(join(home, 'current', 'RELEASE'), 'utf8')).trim()
const commands = async () =>
  (await readFile(join(root, 'calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
const calls = async () => (await commands()).filter((x) => !x.startsWith('show '))

async function makePackage(dir: string, v: string) {
  await mkdir(join(dir, 'dist'), { recursive: true })
  const adapter = join(dir, 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist')
  await mkdir(adapter, { recursive: true })
  await writeFile(join(adapter, 'index.js'), 'export {}\n')
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: '@nerveagents/edge', type: 'module', version: v }),
  )
  await writeFile(join(dir, 'RELEASE'), v + '\n')
  await writeFile(
    join(dir, 'dist', 'cli.js'),
    '#!/usr/bin/env node\nconsole.log("' + v + ' (protocol 1)")\n',
    { mode: 0o755 },
  )
  await writeFile(join(dir, 'dist', 'checkdir-child.js'), 'export {}\n')
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'na-maintenance-')))
  home = join(root, '空 格', '.nerveagents')
  source = join(root, 'first')
  output = ''
  credential = randomUUID()
  const bin = join(root, 'tools')
  await mkdir(bin)
  await mkdir(dirname(home))
  other = join(root, 'project')
  await writeFile(other, randomUUID())
  await makePackage(source, '0.1.0')
  // PATH 里只有测试替身。即使调用的参数完全错了也不会触碰真实用户服务。
  await writeFile(
    join(bin, 'systemctl'),
    `#!/bin/sh
[ "$1" = --user ] || exit 11
shift
echo "$*" >> "$HOME/calls"
if [ "$1" = show ]; then
 case "$*" in
   *FragmentPath*) echo "$FRAGMENT";;
   *DropInPaths*) echo "$DROP_INS";;
   *SubState*) echo "$SUB_STATE";;
   *ActiveState*)
    if [ "$ACTIVE_STATE" = failed-query ];then exit 4;fi
    if [ -f "$HOME/stopped" ];then echo inactive;exit 0;fi
    if [ "$ACTIVE_STATE" = exiting ];then
     if [ -f "$HOME/queried" ];then echo inactive;else >"$HOME/queried";echo deactivating;fi
    else
     echo "$ACTIVE_STATE"
    fi;;
   *) exit 10;;
 esac
fi
if [ "$1" = "$FAIL" ]; then echo "$PRIVATE" >&2;exit 1;fi
if [ "$1" = stop ]; then >"$HOME/stopped"; fi
if [ "$1" = start ] && [ "$BAD_START" = 1 ] && [ ! -e "$HOME/bad-start" ];then
  >"$HOME/bad-start"
  exit 1
fi
`,
    { mode: 0o755 },
  )
  for (const name of ['tar', 'gzip']) await symlink('/usr/bin/' + name, join(bin, name))
  vi.stubEnv('HOME', root)
  vi.stubEnv('PATH', bin)
  vi.stubEnv('NERVEAGENTS_HOME', home)
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'config'))
  vi.stubEnv('PRIVATE', credential)
  vi.stubEnv('FAIL', '')
  vi.stubEnv('ACTIVE_STATE', 'active')
  vi.stubEnv('BAD_START', '')
  vi.stubEnv('SUB_STATE', 'running')
  vi.stubEnv('FRAGMENT', unitPath())
  vi.stubEnv('DROP_INS', '/usr/lib/systemd/user/service.d/global.conf')
  status.mockReset().mockImplementation(async () => ({
    version: await version(),
    runningTurns: 0,
    recovering: false,
  }))
  stop.mockReset().mockImplementation(async () => {
    vi.stubEnv('ACTIVE_STATE', 'inactive')
    return 'stopped'
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
  expect(output).not.toContain(credential)
  expect(output).not.toContain(root)
})

async function installed() {
  await installInitial(home, source)
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({ serverUrl: center, machineId: 'test' }),
  )
  await writeFile(join(home, 'credential'), credential, { mode: 0o600 })
  await mkdir(dirname(unitPath()), { recursive: true })
  await writeFile(unitPath(), (await unitMarker(home)) + '[Unit]\n')
}

async function serve(
  change?: (dir: string) => Promise<unknown>,
  bad?: 'checksum' | 'version' | 'download' | 'manifest',
) {
  const next = join(root, 'next')
  await makePackage(next, '0.2.0')
  await change?.(next)
  const blob = execFileSync('tar', ['--format=ustar', '-czf', '-', '-C', next, '.'])
  const sum = createHash('sha256').update(blob).digest('hex')
  const seen: string[] = []
  const data = {
    version: bad === 'version' ? '0.2.1' : '0.2.0',
    sha256: bad === 'checksum' ? '0'.repeat(64) : sum,
  }
  const missing = vi.fn()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const key = String(url).replace(center + '/edge/', '')
      seen.push(key)
      if (!String(url).startsWith(center + '/edge/') || init?.redirect !== 'error' || init.headers)
        missing()
      if (key === 'version')
        return Response.json(bad === 'manifest' ? { ...data, version: '../unsafe' } : data)
      if (key === 'package.sha256') return new Response(data.sha256 + '\n')
      if (key === 'package.tgz' && bad !== 'download') return new Response(blob)
      return new Response(credential, { status: 503 })
    }),
  )
  return { seen, missing }
}

describe('installation boundary', () => {
  it('can resume with the registration files still linked to the staging directory', async () => {
    await installInitial(home, source)
    const stage = join(home, '.enroll')
    await mkdir(stage, { mode: 0o700 })
    await writeFile(join(stage, 'credential'), credential, { mode: 0o600 })
    await link(join(stage, 'credential'), join(home, 'credential'))
    await verifyHome(home)
  })
  it('installs a private copy even with a group-writable extraction directory', async () => {
    await chmod(source, 0o775)
    await chmod(join(source, 'dist'), 0o775)
    await installInitial(home, source)
    expect((await stat(join(home, 'current', 'dist'))).mode & 0o077).toBe(0)
  })

  it('shows no incomplete release if the first install is interrupted during validation', async () => {
    await writeFile(
      join(source, 'dist', 'cli.js'),
      `import { readdirSync } from 'node:fs'
       if (readdirSync(process.env.NERVEAGENTS_HOME + '/releases').length) process.exit(1)
       console.log("0.1.0 (protocol 1)")`,
    )
    await installInitial(home, source)
    expect(await version()).toBe('0.1.0')
    expect(await uninstall(io)).toBe(0)
  })
  it('can retry an interrupted first install without depending on the source directory', async () => {
    await installInitial(home, source)
    expect((await stat(home)).mode & 0o077).toBe(0)
    expect(await current()).toMatch(/^releases\/[a-zA-Z0-9.-]+$/)
    expect(await readlink(join(home, 'bin', 'nerveagents-edge'))).toBe('../current/dist/cli.js')
    await rm(join(home, 'bin', 'nerveagents-edge'))
    await installInitial(home, source)
    await rm(source, { recursive: true })
    expect(await version()).toBe('0.1.0')
    expect((await stat(join(home, 'bin', 'nerveagents-edge'))).mode & 0o100).toBeTruthy()
    await verifyHome(home)
  })
  it('never takes over an unmarked nonempty directory or a symlink', async () => {
    await mkdir(home)
    await writeFile(join(home, 'data'), 'keep')
    await expect(installInitial(home, source)).rejects.toThrow()
    expect(await uninstall(io)).not.toBe(0)
    expect(await readFile(join(home, 'data'), 'utf8')).toBe('keep')
    await rm(home, { recursive: true })
    await symlink(source, home)
    await expect(installInitial(home, source)).rejects.toThrow()
    expect(await uninstall(io)).not.toBe(0)
    expect(existsSync(join(source, 'RELEASE'))).toBe(true)
    expect(await commands()).toEqual([])
  })
  it('refuses an unmarked service and paths above the home directory', async () => {
    await installed()
    await writeFile(unitPath(), '[Unit]\n')
    expect(await uninstall(io)).not.toBe(0)
    await serve()
    expect(await upgrade(io, true)).not.toBe(0)
    expect(await commands()).toEqual([])
    await expect(verifyHome(root)).rejects.toThrow()
    await expect(verifyHome('/')).rejects.toThrow()
    expect(await version()).toBe('0.1.0')
  })
  it('does not clobber existing credentials or replace a foreign command', async () => {
    await installed()
    await expect(installInitial(home, source)).rejects.toThrow()
    expect((await readFile(join(home, 'credential'), 'utf8')) === credential).toBe(true)
    await rm(join(home, 'credential'))
    await rm(join(home, 'config.json'))
    await rm(join(home, 'bin', 'nerveagents-edge'))
    await symlink(other, join(home, 'bin', 'nerveagents-edge'))
    await expect(installInitial(home, source)).rejects.toThrow()
    expect(await readlink(join(home, 'bin', 'nerveagents-edge'))).toBe(other)
  })
  it('serializes enroll, upgrade and uninstall, including exceptions', async () => {
    await installed()
    await expect(
      withMaintenance(home, async () => {
        expect(await uninstall(io)).not.toBe(0)
        expect(await commands()).toEqual([])
        throw new Error('interrupted')
      }),
    ).rejects.toThrow('interrupted')
    await withMaintenance(home, async () => verifyHome(home))
  })
})
it.each(['nerveagents-edge.service.d', 'nerveagents-.service.d'])(
  'refuses upgrade and uninstall when a foreign %s override is loaded',
  async (name) => {
    await installed()
    await serve()
    vi.stubEnv(
      'DROP_INS',
      '/usr/lib/systemd/user/service.d/global.conf ' + join(root, name, 'override.conf'),
    )
    expect(await upgrade(io, true)).toBe(2)
    expect(output).toMatch(/override/)
    output = ''
    expect(await uninstall(io)).toBe(2)
    expect(output).toMatch(/override/)
    expect(await calls()).toEqual([])
    expect(await version()).toBe('0.1.0')
    expect(existsSync(unitPath())).toBe(true)
  },
)

// Type=exec 已经成功返回，但新版 run 在获取运行锁前就退出。跳过状态轮询的十五秒。
async function restarting() {
  await installed()
  await serve()
  const before = await current()
  const local = await vi.importActual<typeof import('../../src/service/status.js')>(
    '../../src/service/status.js',
  )
  status.mockResolvedValueOnce({ runningTurns: 0 }).mockImplementationOnce(async () => {
    const clock = performance
    vi.stubGlobal('performance', { now: () => clock.now() + 16000 })
    vi.stubEnv('ACTIVE_STATE', 'activating')
    vi.stubEnv('SUB_STATE', 'auto-restart')
    return local.readStatus(home)
  })
  stop
    .mockImplementationOnce(async () => {
      vi.stubEnv('ACTIVE_STATE', 'inactive')
      return 'stopped'
    })
    .mockImplementationOnce(local.requestIdleStop)
  return { before, local }
}

describe('upgrade', () => {
  it('recovers the unchanged release if the idle shutdown reply is lost after exit', async () => {
    await installed()
    await serve()
    stop.mockImplementationOnce(async () => {
      vi.stubEnv('ACTIVE_STATE', 'inactive')
      throw new Error(credential)
    })
    expect(await upgrade(io, false)).not.toBe(0)
    expect(await version()).toBe('0.1.0')
    expect(await calls()).toEqual(['start ' + UNIT])
    expect(output).toMatch(/previous.*running/i)
  })
  it('waits for systemd if the idle shutdown reply is lost while exiting', async () => {
    await installed()
    await serve()
    const before = await current()
    stop.mockImplementationOnce(async () => {
      vi.stubEnv('ACTIVE_STATE', 'exiting')
      throw new Error(credential)
    })
    expect(await upgrade(io, false)).not.toBe(0)
    expect((await commands()).filter((line) => line.includes('ActiveState'))).toHaveLength(2)
    expect(await current()).toBe(before)
    expect(await calls()).toEqual(['start ' + UNIT])
    expect(output).toMatch(/previous.*running/i)
  })
  it('never restarts or forces an unresponsive running process', async () => {
    await installed()
    await serve()
    const release = await acquireLock(home)
    stop.mockRejectedValueOnce(new Error(credential))
    try {
      expect(await upgrade(io, false)).not.toBe(0)
      expect(await version()).toBe('0.1.0')
      expect(await calls()).toEqual([])
      expect(output).toMatch(/status/)
    } finally {
      await release()
    }
  })
  it('lets an idle service finish exiting without a second stop', async () => {
    await installed()
    await serve()
    vi.stubEnv('FAIL', 'stop')
    stop.mockImplementationOnce(async () => {
      vi.stubEnv('ACTIVE_STATE', 'exiting')
      return 'stopped'
    })
    expect(await upgrade(io, false)).toBe(0)
    expect(stop).toHaveBeenCalledTimes(1)
    expect((await commands()).filter((line) => line.includes('ActiveState'))).toHaveLength(2)
    expect(await calls()).toEqual(['start ' + UNIT])
    expect(await version()).toBe('0.2.0')
  })
  it('restores the old service when systemd loses the state after idle shutdown', async () => {
    await installed()
    await serve()
    stop.mockImplementationOnce(async () => {
      vi.stubEnv('ACTIVE_STATE', 'failed-query')
      return 'stopped'
    })
    expect(await upgrade(io, false)).not.toBe(0)
    expect(await version()).toBe('0.1.0')
    expect(await calls()).toEqual(['start ' + UNIT])
    expect(output).toMatch(/previous.*running/i)
  })
  it('does not interrupt another instance that takes the lock after idle shutdown', async () => {
    await installed()
    await serve()
    let release: (() => Promise<void>) | undefined
    stop.mockImplementationOnce(async () => {
      release = await acquireLock(home)
      vi.stubEnv('ACTIVE_STATE', 'active')
      return 'stopped'
    })
    try {
      expect(await upgrade(io, false)).not.toBe(0)
      expect(await version()).toBe('0.1.0')
      expect(await calls()).toEqual([])
    } finally {
      await release?.()
    }
  })
  it('never forces a busy replacement to stop during rollback', async () => {
    await installed()
    await serve()
    const before = await current()
    let release: (() => Promise<void>) | undefined
    status.mockResolvedValueOnce({ runningTurns: 0 }).mockImplementationOnce(async () => {
      release = await acquireLock(home)
      vi.stubEnv('ACTIVE_STATE', 'active')
      return { version: '0.2.1', runningTurns: 1 }
    })
    stop
      .mockImplementationOnce(async () => {
        vi.stubEnv('ACTIVE_STATE', 'inactive')
        return 'stopped'
      })
      .mockResolvedValueOnce('busy')
    try {
      expect(await upgrade(io, false)).not.toBe(0)
      expect(await calls()).toEqual(['start ' + UNIT])
      expect(await version()).toBe('0.2.0')
      expect(existsSync(join(home, before))).toBe(true)
      expect(output).toMatch(/previous.*retained/i)
    } finally {
      await release?.()
    }
  })
  it('does not touch a foreign service substituted during download', async () => {
    await installed()
    await serve()
    status.mockImplementationOnce(async () => {
      await writeFile(unitPath(), '[Unit]\n')
      return { runningTurns: 0 }
    })
    expect(await upgrade(io, false)).not.toBe(0)
    expect(await version()).toBe('0.1.0')
    expect(stop).not.toHaveBeenCalled()
    expect(await calls()).toEqual([])
  })
  it('does not follow a substituted credential link or change its target permissions', async () => {
    await installed()
    await serve()
    const mode = (await stat(other)).mode
    await rm(join(home, 'credential'))
    await symlink(other, join(home, 'credential'))
    expect(await upgrade(io, true)).not.toBe(0)
    expect((await stat(other)).mode).toEqual(mode)
    expect(await commands()).toEqual([])
  })
  it('refuses to stop a manually started instance instead of the service', async () => {
    await installed()
    await serve()
    vi.stubEnv('ACTIVE_STATE', 'inactive')
    const release = await acquireLock(home)
    try {
      expect(await upgrade(io, false)).not.toBe(0)
      expect(stop).not.toHaveBeenCalled()
      expect(await calls()).toEqual([])
    } finally {
      await release()
    }
  })
  it('rolls back when the service comes up with the wrong version', async () => {
    await installed()
    await serve()
    status.mockResolvedValueOnce({ version: '0.1.5' })
    const before = await current()
    expect(await upgrade(io, true)).not.toBe(0)
    expect(await current()).toBe(before)
    expect(output).toMatch(/previous/i)
  })
  it('can upgrade a stopped service without claiming a busy one is idle', async () => {
    await installed()
    await serve()
    stop.mockResolvedValue('absent')
    status.mockResolvedValueOnce(undefined)
    expect(await upgrade(io, false)).not.toBe(0)
    expect(await calls()).toEqual([])
    vi.stubEnv('ACTIVE_STATE', 'inactive')
    status.mockResolvedValueOnce(undefined)
    expect(await upgrade(io, false)).toBe(0)
  })
  it('refuses an unmarked program selected in place of the installed release', async () => {
    await installed()
    await serve()
    const foreign = join('releases', randomUUID())
    await mkdir(join(home, foreign), { mode: 0o700 })
    await rm(join(home, 'current'))
    await symlink(foreign, join(home, 'current'))
    expect(await upgrade(io, true)).not.toBe(0)
    expect(existsSync(join(home, foreign))).toBe(true)
    expect(await commands()).toEqual([])
  })

  it('checks the subpath, switches in place, keeps machine data, and can run twice', async () => {
    await installed()
    const before = await current()
    const { seen, missing } = await serve()
    for (let i = 0; i < 2; i++) {
      expect(await upgrade(io, false)).toBe(0)
      expect(await version()).toBe('0.2.0')
      expect((await readFile(join(home, 'credential'), 'utf8')) === credential).toBe(true)
    }
    expect(await current()).not.toBe(before)
    expect(missing).not.toHaveBeenCalled()
    expect(seen).toContain('version')
    expect(seen).toContain('package.tgz')
    expect(await calls()).toEqual(['start ' + UNIT, 'start ' + UNIT])
  })
  it.each(['checksum', 'version', 'download', 'manifest'] as const)(
    'does not stop on %s error',
    async (reason) => {
      await installed()
      await serve(undefined, reason)
      expect(await upgrade(io, true)).not.toBe(0)
      expect(await version()).toBe('0.1.0')
      expect(await calls()).toEqual([])
    },
  )
  it.each([
    ['switch', 'file'],
    ['switch', 'link'],
    ['rollback', 'file'],
    ['rollback', 'link'],
  ])('does not overwrite current replaced before %s with a foreign %s', async (when, kind) => {
    await installed()
    await serve()
    const path = join(home, 'current')
    let calls = 0
    if (when === 'rollback') {
      status.mockResolvedValueOnce({ runningTurns: 0 }).mockResolvedValueOnce({ version: 'wrong' })
    }
    stop.mockImplementation(async () => {
      vi.stubEnv('ACTIVE_STATE', 'inactive')
      if (++calls === (when === 'switch' ? 1 : 2)) {
        await rm(path)
        if (kind === 'file') await writeFile(path, 'keep')
        else await symlink(other, path)
      }
      return 'stopped'
    })
    expect(await upgrade(io, false)).toBe(2)
    if (kind === 'file') expect(await readFile(path, 'utf8')).toBe('keep')
    else expect(await current()).toBe(other)
  })
  it('syncs the selected program on install, switch and rollback', async () => {
    const sync = storage.syncDir
    const versions: string[] = []
    vi.spyOn(storage, 'syncDir').mockImplementation(async (path) => {
      if (path === home) versions.push(await version())
      await sync(path)
    })
    await installed()
    await serve()
    status.mockResolvedValueOnce({ runningTurns: 0 }).mockResolvedValueOnce({ version: 'wrong' })
    expect(await upgrade(io, false)).toBe(2)
    expect(versions).toEqual(['0.1.0', '0.2.0', '0.1.0'])
  })
  it('exposes only the old release if a download is interrupted', async () => {
    await installed()
    const before = await readdir(join(home, 'releases'))
    let during: string[] | undefined
    vi.stubGlobal('fetch', async () => {
      during = await readdir(join(home, 'releases'))
      throw Error('disconnected')
    })
    expect(await upgrade(io, false)).toBe(2)
    expect(during).toEqual(before)
    expect(await calls()).toEqual([])
    expect(await uninstall(io)).toBe(0)
  })
  it.each(['before shutdown', 'after restart'])(
    'preserves a foreign program substituted %s',
    async (when) => {
      await installed()
      await serve()
      const old = join(home, await current())
      status.mockImplementationOnce(async () => {
        const v = await version()
        await rename(old, join(root, 'original'))
        await mkdir(old, { mode: 0o700 })
        await writeFile(join(old, 'foreign'), 'keep')
        return { version: v, runningTurns: 0 }
      })
      expect(await upgrade(io, when === 'after restart')).toBe(2)
      expect(await readFile(join(old, 'foreign'), 'utf8')).toBe('keep')
      if (when === 'before shutdown') expect(stop).not.toHaveBeenCalled()
    },
  )
  it.each(['dist/checkdir-child.js', 'node_modules/@agentclientprotocol/codex-acp/dist/index.js'])(
    'rejects an empty %s before stopping',
    async (file) => {
      await installed()
      await serve((dir) => writeFile(join(dir, file), ''))
      expect(await upgrade(io, true)).toBe(2)
      expect(await version()).toBe('0.1.0')
      expect(await calls()).toEqual([])
    },
  )
  it('rejects links in the downloaded package and requires both entry points', async () => {
    await installed()
    await serve((dir) => symlink(other, join(dir, 'unexpected')))
    expect(await upgrade(io, true)).not.toBe(0)
    await rm(join(root, 'next'), { recursive: true })
    await serve((dir) => rm(join(dir, 'dist', 'checkdir-child.js')))
    expect(await upgrade(io, true)).not.toBe(0)
    expect(await version()).toBe('0.1.0')
    expect(await calls()).toEqual([])
  })
  it('rejects the wrong executable even when the manifest is correct', async () => {
    await installed()
    await serve((dir) =>
      writeFile(join(dir, 'dist', 'cli.js'), 'console.log("0.1.0 (protocol 1)")'),
    )
    expect(await upgrade(io, true)).not.toBe(0)
    expect(await calls()).toEqual([])
  })
  it.each(['active', 'recovering', 'late', 'unknown'] as const)(
    'demands confirmation for %s work',
    async (state) => {
      await installed()
      await serve()
      if (state === 'active') status.mockResolvedValueOnce({ runningTurns: 1 })
      if (state === 'recovering')
        status.mockResolvedValueOnce({ recovering: true, runningTurns: 0 })
      if (state === 'late') stop.mockResolvedValueOnce('busy')
      if (state === 'unknown') status.mockRejectedValueOnce(new Error(credential))
      expect(await upgrade(io, false)).not.toBe(0)
      expect(output).toContain('--yes')
      expect(await calls()).toEqual([])
      expect(await version()).toBe('0.1.0')
      expect(await upgrade(io, true)).toBe(0)
    },
  )
  it('refuses a service loaded from a different unit', async () => {
    await installed()
    await serve()
    vi.stubEnv('FRAGMENT', other)
    expect(await upgrade(io, true)).not.toBe(0)
    expect(await calls()).toEqual([])
  })
  it('does not switch if stopping fails', async () => {
    await installed()
    await serve()
    vi.stubEnv('FAIL', 'stop')
    expect(await upgrade(io, true)).not.toBe(0)
    expect(await version()).toBe('0.1.0')
    expect(await calls()).toEqual(['stop ' + UNIT])
  })
  it('cancels auto-restart under the run lock and restores the old release', async () => {
    const { before, local } = await restarting()
    // 用崩溃后留下的套接字验证，只有运行锁能证明进程还在。
    const socket = join(home, 'run', 'status.sock')
    const close = await local.serveStatus(home, () => undefined, vi.fn())
    try {
      await rename(socket, socket + '.stale')
    } finally {
      await close()
    }
    await rename(socket + '.stale', socket)
    expect((await stat(socket)).isSocket()).toBe(true)
    const run = systemd.runSystemctl
    const locks: boolean[] = []
    vi.spyOn(systemd, 'runSystemctl').mockImplementation(async (...args) => {
      if (args[1] === '--property=SubState' || args[0] === 'stop') locks.push(await isRunning(home))
      return run(...args)
    })
    expect(await upgrade(io, false)).toBe(2)
    expect(await current()).toBe(before)
    expect(await calls()).toEqual(['start ' + UNIT, 'stop ' + UNIT, 'start ' + UNIT])
    expect(locks).toEqual([false, true, true])
    expect(await isRunning(home)).toBe(false)
    expect(output).toMatch(/previous.*running/i)
  })
  it.each(['running', 'new instance', 'foreign service', 'different release'] as const)(
    'leaves auto-restart alone after a change to %s',
    async (change) => {
      const { before } = await restarting()
      let release: (() => Promise<void>) | undefined
      const run = systemd.runSystemctl
      let changed = false
      vi.spyOn(systemd, 'runSystemctl').mockImplementation(async (...args) => {
        const result = await run(...args)
        if (args[1] === '--property=SubState' && !changed) {
          changed = true
          if (change === 'running') vi.stubEnv('SUB_STATE', 'running')
          if (change === 'new instance') release = await acquireLock(home)
          if (change === 'foreign service') vi.stubEnv('FRAGMENT', other)
          if (change === 'different release') {
            await rm(join(home, 'current'))
            await symlink(before, join(home, 'current'))
          }
        }
        return result
      })
      try {
        expect(await upgrade(io, false)).toBe(2)
        expect(changed).toBe(true)
        expect(await calls()).toEqual(['start ' + UNIT])
        expect(await isRunning(home)).toBe(change === 'new instance')
        expect(existsSync(join(home, before))).toBe(true)
        expect(output).toMatch(/previous.*retained/i)
      } finally {
        await release?.()
      }
    },
  )
  it('keeps a pre-existing auto-restart pending without confirmation', async () => {
    await installed()
    await serve()
    stop.mockResolvedValueOnce('absent')
    vi.stubEnv('ACTIVE_STATE', 'activating')
    vi.stubEnv('SUB_STATE', 'auto-restart')
    expect(await upgrade(io, false)).toBe(2)
    expect(await calls()).toEqual([])
    expect(await version()).toBe('0.1.0')
    expect(output).toContain('--yes')
  })
  it('retains both versions if canceling auto-restart fails', async () => {
    const { before } = await restarting()
    vi.stubEnv('FAIL', 'stop')
    expect(await upgrade(io, false)).toBe(2)
    expect(await calls()).toEqual(['start ' + UNIT, 'stop ' + UNIT])
    expect(await version()).toBe('0.2.0')
    expect(existsSync(join(home, before))).toBe(true)
    expect(await isRunning(home)).toBe(false)
    expect(output).toMatch(/previous.*retained/i)
  })
  it('restores the original program and restarts it after a failed start', async () => {
    await installed()
    await serve()
    vi.stubEnv('BAD_START', '1')
    const before = await current()
    expect(await upgrade(io, true)).not.toBe(0)
    expect(await current()).toBe(before)
    expect(output).toMatch(/previous/i)
    expect((await calls()).filter((s) => s === 'start ' + UNIT)).toHaveLength(2)
  })
})
describe('uninstall', () => {
  it('removes the interrupted bootstrap link only, leaving unrelated files alone', async () => {
    await installed()
    const stage = await mkdtemp(
      join(dirname(unitPath()), '.nerveagents-' + (await installationId(home)) + '-'),
    )
    await link(unitPath(), join(stage, UNIT))
    await writeFile(join(stage, 'other'), 'keep')
    expect(await uninstall(io)).toBe(0)
    expect(await calls()).toEqual(['stop ' + UNIT, 'disable ' + UNIT, 'daemon-reload'])
    expect(existsSync(unitPath())).toBe(false)
    expect(existsSync(join(stage, UNIT))).toBe(false)
    expect(await readFile(join(stage, 'other'), 'utf8')).toBe('keep')
  })

  it('leaves the project, CLI data and unrelated units alone', async () => {
    await installed()
    const otherUnit = join(dirname(unitPath()), 'unrelated.service')
    const cli = join(root, 'cli-data')
    await writeFile(otherUnit, 'keep')
    await writeFile(cli, 'keep')
    const project = await readFile(other, 'utf8')
    await symlink(other, join(home, 'external'))
    expect(await uninstall(io)).toBe(0)
    expect(existsSync(home)).toBe(false)
    expect(existsSync(unitPath())).toBe(false)
    expect(await calls()).toEqual(['stop ' + UNIT, 'disable ' + UNIT, 'daemon-reload'])
    expect(await readFile(other, 'utf8')).toBe(project)
    expect(await readFile(cli, 'utf8')).toBe('keep')
    expect(await readFile(otherUnit, 'utf8')).toBe('keep')
  })
  it.each(['stop', 'disable', 'daemon-reload'])(
    'preserves the installation on %s failure',
    async (op) => {
      await installed()
      vi.stubEnv('FAIL', op)
      expect(await uninstall(io)).not.toBe(0)
      expect(await version()).toBe('0.1.0')
      expect(existsSync(unitPath())).toBe(true)
    },
  )
  it('rejects removing files while a manual process is running', async () => {
    await installed()
    await rm(unitPath())
    const release = await acquireLock(home)
    try {
      expect(await uninstall(io)).not.toBe(0)
      expect(await version()).toBe('0.1.0')
      expect(await calls()).toEqual([])
    } finally {
      await release()
    }
    expect(await uninstall(io)).toBe(0)
    expect(await commands()).toEqual([])
  })
})

it('正常升级前有待发记录时先等待确认，不下载或停服', async () => {
  await installed()
  const { seen } = await serve()
  status.mockResolvedValueOnce({ runningTurns: 0, recovering: false, waitingRecords: 1 })
  expect(await upgrade(io, false)).toBe(2)
  expect(seen).toEqual([])
  expect(output).toMatch(/confirmation/)
  expect(await calls()).toEqual([])
})

it('升级命令放开维护锁后再检查实际生效，不把等待中的本机状态当成运行成功', async () => {
  await installed()
  await serve()
  let verified = false
  status
    .mockResolvedValueOnce({ runningTurns: 0 })
    .mockResolvedValueOnce({ version: '0.2.0', awaitingActivation: true })
    .mockImplementationOnce(async () => {
      await withMaintenance(home, async () => {
        verified = true
      })
      return { version: '0.2.0' }
    })
  expect(await upgrade(io, false)).toBe(0)
  expect(verified).toBe(true)
})

it('卸载覆盖本次安装内的活动根和保留根，不跟随其他目录中的链接', async () => {
  const { writeLegacyMachine } = await import('./upgrade-cases.js')
  const { activeGeneration } = await import('../edge-helpers.js')
  const { loadConfig } = await import('../../src/config/config.js')
  await installed()
  const config = await loadConfig(home)
  await writeLegacyMachine(home, config.machineId)
  await activeGeneration(config)
  expect(
    (await readdir(join(home, 'machines'))).some((name) => name.startsWith('.retained-')),
  ).toBe(true)
  await symlink(other, join(home, 'machines', 'external'))
  const existing = await readFile(other)
  expect(await uninstall(io)).toBe(0)
  expect(existsSync(home)).toBe(false)
  expect(await readFile(other)).toEqual(existing)
})
