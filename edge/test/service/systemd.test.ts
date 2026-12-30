import { randomUUID } from 'node:crypto'
import {
  access,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installService } from '../../src/cli/install-service.js'
import { uninstall } from '../../src/cli/uninstall.js'
import { installationId, installInitial, withMaintenance } from '../../src/service/installation.js'
import { acquireLock } from '../../src/service/lock.js'
import { unitMarker, unitPath, UNIT } from '../../src/service/systemd.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rm: vi.fn(fs.rm) }
})

const status = vi.hoisted(() => vi.fn())
vi.mock('../../src/service/status.js', () => ({ readStatus: status }))

const node = process.execPath
let root: string, home: string, cli: string, secret: string, out: string, err: string
const io = {
  stdout: (s: string) => {
    out += s
  },
  stderr: (s: string) => {
    err += s
  },
}
const commands = async () =>
  (await readFile(join(root, 'calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
const actions = async () =>
  (await commands()).filter((s) => !s.startsWith('show ') && !s.startsWith('loginctl '))
const unit = () => readFile(unitPath(), 'utf8')
const noUnit = () => expect(access(unitPath())).rejects.toMatchObject({ code: 'ENOENT' })

// 只有替身可以执行，任何参数都不可能调用本机服务或登录管理器。
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'na-unit-')))
  home = join(root, '目录 %n $HOME \\ "x"', 'edge')
  const bin = join(root, 'bin')
  cli = join(root, '旧目录 %h $HOME \\ "x"', 'codex')
  out = err = ''
  secret = randomUUID()
  vi.stubEnv('HOME', root)
  vi.stubEnv('PATH', bin)
  vi.stubEnv('XDG_CONFIG_HOME', join(root, '配置 空格'))
  vi.stubEnv('NERVEAGENTS_HOME', home)
  vi.stubEnv('CODEX_HOME', join(root, 'agent'))
  vi.stubEnv('NODE_EXTRA_CA_CERTS', undefined)
  vi.stubEnv('PRIVATE', secret)
  vi.stubEnv('FAIL', '')
  vi.stubEnv('OTHER', '')
  vi.stubEnv('STATE', '')
  vi.stubEnv('LINGER', 'yes')
  vi.stubEnv('FRAGMENT', unitPath())
  await mkdir(bin)
  await writeFile(
    join(bin, 'systemctl'),
    `#!/bin/sh
[ "$1" = --user ] || exit 9
shift
printf '%s\\n' "$*" >> "$HOME/calls"
if [ "$1" = "$FAIL" ]; then echo "$PRIVATE" >&2; exit 1; fi
if [ "$1" = show ]; then
 case "$2" in
   --property=FragmentPath)
     if [ "$OTHER" = before ] || { [ "$OTHER" = after ] && [ -f "$HOME/reloaded" ]; }; then echo "$PRIVATE"
     elif [ -f "$FRAGMENT" ]; then echo "$FRAGMENT"
     fi;;
   --property=DropInPaths)
     echo "/usr/lib/systemd/user/service.d/global.conf"
     if [ "$OTHER" = override ]; then echo "/tmp/nerveagents-edge.service.d/override.conf"; fi
     if [ "$OTHER" = prefix ]; then echo "/tmp/nerveagents-.service.d/override.conf"; fi;;
   --property=ActiveState)
     if [ -n "$STATE" ]; then echo "$STATE"
     elif [ -f "$HOME/started" ]; then echo active
     else echo inactive; fi;;
   *) exit 8;;
 esac
fi
if [ "$1" = daemon-reload ]; then
  > "$HOME/reloaded"
  if [ "$OTHER" = replaced ]; then echo "$PRIVATE" > "$FRAGMENT"; fi
fi
if [ "$1" = enable ]; then > "$HOME/started"; fi
exit 0
`,
    { mode: 0o700 },
  )
  await writeFile(
    join(bin, 'loginctl'),
    `#!/bin/sh
printf 'loginctl %s\\n' "$*" >> "$HOME/calls"
if [ "$1" = "$FAIL" ]; then echo "$PRIVATE" >&2; exit 1; fi
if [ "$1" = show-user ]; then echo "$LINGER"; fi
`,
    { mode: 0o700 },
  )
  await mkdir(dirname(home))
  await mkdir(dirname(cli))
  await writeFile(cli, '#!/bin/sh\nexit 9\n', { mode: 0o700 })
  const source = join(root, 'source')
  await mkdir(join(source, 'dist'), { recursive: true })
  const adapter = join(source, 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist')
  await mkdir(adapter, { recursive: true })
  await writeFile(join(adapter, 'index.js'), 'export {}\n')
  await writeFile(join(source, 'package.json'), JSON.stringify({ version: '0.1.0' }))
  await writeFile(join(source, 'dist', 'cli.js'), 'console.log("0.1.0 (protocol 1)")')
  await writeFile(join(source, 'dist', 'checkdir-child.js'), 'export {}\n')
  await writeFile(join(source, 'RELEASE'), '0.1.0')
  await installInitial(home, source)
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({
      serverUrl: 'https://center.example',
      machineId: randomUUID(),
      agents: { codex: { cliPath: cli } },
    }),
  )
  await writeFile(join(home, 'credential'), secret, { mode: 0o600 })
  process.execPath = join(root, '节点 %h ${USER}', 'node')
  status.mockReset().mockResolvedValue({ version: '0.1.0', link: 'connecting', runningTurns: 0 })
})
afterEach(async () => {
  process.execPath = node
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
  expect(out + err).not.toContain(secret)
  expect(out + err).not.toContain(root)
})

it('enables a private, escaped service for the enrolled Codex and Node with no center connection', async () => {
  vi.stubEnv('NODE_EXTRA_CA_CERTS', join(root, 'trust.pem'))
  status.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error(secret))
  expect(await installService(io)).toBe(0)
  expect(err).toBe('')
  expect(out).toMatch(/running/i)
  expect((await stat(unitPath())).mode & 0o777).toBe(0o600)
  const text = await unit()
  expect(text.startsWith(await unitMarker(home))).toBe(true)
  const escaped = (s: string) => JSON.stringify(s.replaceAll('%', '%%')).slice(1, -1)
  expect(text).toContain(
    'ExecStart=":' +
      escaped(process.execPath) +
      '" "' +
      escaped(join(home, 'current', 'dist', 'cli.js')) +
      '" run\n',
  )
  expect(text).toContain('Environment="HOME=' + escaped(root) + '"\n')
  expect(text).toContain('Environment="NERVEAGENTS_HOME=' + escaped(home) + '"\n')
  expect(text).toContain(
    'Environment="PATH=' + escaped(dirname(process.execPath)) + ':' + escaped(dirname(cli)) + ':',
  )
  expect(text).toContain('Environment="CODEX_HOME=' + join(root, 'agent') + '"\n')
  expect(text).toContain('Environment="NODE_EXTRA_CA_CERTS=' + join(root, 'trust.pem') + '"\n')
  expect(text).not.toContain(secret)
  expect(text).not.toMatch(/PRIVATE|https:\/\/center|credential/)
  for (const line of [
    'Type=exec',
    'Restart=on-failure',
    'RestartPreventExitStatus=2',
    'KillMode=mixed',
    'TimeoutStopSec=40s',
    'WantedBy=default.target',
  ])
    expect(text.split('\n')).toContain(line)
  expect(text).toMatch(/^RestartSec=[1-9]\d*s$/m)
  expect(await actions()).toEqual(['daemon-reload', 'enable --now ' + UNIT])
  expect(await commands()).toContain(
    'loginctl enable-linger --no-ask-password ' + process.getuid!(),
  )
  expect(await commands()).toContain(
    'loginctl show-user --property=Linger --value ' + process.getuid!(),
  )
  expect(status).toHaveBeenCalledWith(home)
  expect(status).toHaveBeenCalledTimes(4)
})

it.each(['enable-linger', 'show-user', 'disabled'])(
  'explains how to keep running after logout if %s fails',
  async (reason) => {
    vi.stubEnv('FAIL', reason)
    vi.stubEnv('LINGER', 'no')
    expect(await installService(io)).toBe(0)
    expect(out).toMatch(/running/i)
    expect(err).toMatch(/log out|logout/i)
    expect(err).toContain('loginctl enable-linger')
    expect(err).toMatch(/administrator/i)
  },
)

it.each(['config.json', 'credential'])(
  'refuses missing %s before touching systemd',
  async (name) => {
    await rm(join(home, name))
    expect(await installService(io)).toBe(2)
    expect(err).toContain(name)
    expect(await commands()).toEqual([])
    await noUnit()
  },
)

it('refuses a missing or moved Codex even if another appears on PATH', async () => {
  await rm(cli)
  await writeFile(join(root, 'bin', 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  expect(await installService(io)).toBe(2)
  expect(err).toMatch(/codex.*config.json/i)
  expect(await commands()).toEqual([])
  await noUnit()
})

it('checks the installed release and its entry point before enabling anything', async () => {
  await rm(join(home, 'current', 'dist', 'cli.js'))
  expect(await installService(io)).toBe(2)
  expect(await commands()).toEqual([])
  await noUnit()
})

it.each(['relative', '/tmp/ignored\nExecStart=/bin/false'])(
  'refuses an unsafe environment path %s',
  async (value) => {
    vi.stubEnv('CODEX_HOME', value)
    expect(await installService(io)).toBe(2)
    expect(await commands()).toEqual([])
    await noUnit()
  },
)

it.each(['file', 'link', 'hardlink', 'parent'])(
  'does not replace a foreign service or follow a link (%s)',
  async (kind) => {
    const other = join(root, 'other')
    await mkdir(dirname(dirname(unitPath())), { recursive: true, mode: 0o700 })
    if (kind === 'parent') {
      await mkdir(other)
      await symlink(other, dirname(unitPath()))
    } else {
      await mkdir(dirname(unitPath()), { mode: 0o700 })
      await writeFile(other, await unitMarker(home))
      if (kind === 'file') await writeFile(unitPath(), secret)
      if (kind === 'link') await symlink(other, unitPath())
      if (kind === 'hardlink') await link(other, unitPath())
    }
    expect(await installService(io)).toBe(2)
    expect(err).toMatch(kind === 'parent' ? /directory/ : /different installation/)
    expect(await commands()).toEqual([])
    if (kind === 'file') expect(await unit()).toBe(secret)
    else if (kind === 'parent') await noUnit()
    else expect(await readFile(other, 'utf8')).toBe(await unitMarker(home))
  },
)

it.each(['before', 'after'])('refuses a different loaded unit %s daemon-reload', async (when) => {
  vi.stubEnv('OTHER', when)
  expect(await installService(io)).toBe(2)
  expect(err).toMatch(/different/)
  expect(await actions()).toEqual(when === 'before' ? [] : ['daemon-reload'])
  if (when === 'before') await noUnit()
})

it('refuses a manual instance and never stops it', async ({ onTestFinished }) => {
  onTestFinished(await acquireLock(home))
  expect(await installService(io)).toBe(2)
  expect(err).toMatch(/running/i)
  expect(await actions()).toEqual([])
  await noUnit()
})

it('does not overwrite or restart an already running service on a retry', async ({
  onTestFinished,
}) => {
  expect(await installService(io)).toBe(0)
  onTestFinished(await acquireLock(home))
  const ino = (await stat(unitPath())).ino
  expect(await installService(io)).toBe(0)
  expect((await stat(unitPath())).ino).toBe(ino)
  expect((await actions()).some((s) => /^(stop|restart|disable) /.test(s))).toBe(false)
  vi.stubEnv('CODEX_HOME', join(root, 'changed'))
  expect(await installService(io)).toBe(2)
  expect((await stat(unitPath())).ino).toBe(ino)
})

it('serializes service installation with the other management commands', async () => {
  expect(await withMaintenance(home, () => installService(io))).toBe(2)
  expect(await commands()).toEqual([])
  await noUnit()
})

it.each(['show', 'daemon-reload', 'enable'])(
  'keeps enrollment and allows retry after a failed %s',
  async (cmd) => {
    vi.stubEnv('FAIL', cmd)
    expect(await installService(io)).toBe(2)
    expect(out).toBe('')
    expect(err).toContain('systemctl --user')
    expect(await readFile(join(home, 'credential'), 'utf8')).toBe(secret)
    vi.stubEnv('FAIL', '')
    expect(await installService(io)).toBe(0)
    expect((await unit()).startsWith(await unitMarker(home))).toBe(true)
  },
)

it('does not report success for a service that exits immediately after exec', async () => {
  vi.stubEnv('STATE', 'failed')
  status.mockResolvedValue(undefined)
  expect(await installService(io)).toBe(2)
  expect(await actions()).toContain('enable --now ' + UNIT)
  expect(err).toMatch(/status|logs/)
  expect(out).toBe('')
})

it.each(["'", '"', '\\', ':'])(
  'rejects %s in the Node directory before writing an invalid service',
  async (c) => {
    process.execPath = join(root, 'node' + c + 'bin', 'node')
    expect(await installService(io)).toBe(2)
    expect(err).toMatch(/node/i)
    expect(await commands()).toEqual([])
    await noUnit()
  },
)

it('does not start a service if its file was replaced during reload', async () => {
  vi.stubEnv('OTHER', 'replaced')
  expect(await installService(io)).toBe(2)
  expect(await actions()).toEqual(['daemon-reload'])
  expect((await unit()).trim()).toBe(secret)
})

it.each(['override', 'prefix'])(
  'refuses a service-specific %s before starting any program',
  async (which) => {
    vi.stubEnv('OTHER', which)
    expect(await installService(io)).toBe(2)
    expect(err).toMatch(/override/i)
    expect(await actions()).toEqual(['daemon-reload'])
  },
)

it('refuses a recorded Codex program that is no longer executable', async () => {
  await chmod(cli, 0o600)
  expect(await installService(io)).toBe(2)
  expect(err).toMatch(/codex.*config.json/i)
  expect(await commands()).toEqual([])
  await noUnit()
})

it('updates an inactive managed unit when the service environment changes', async () => {
  vi.stubEnv('FAIL', 'enable')
  expect(await installService(io)).toBe(2)
  vi.stubEnv('FAIL', '')
  vi.stubEnv('CODEX_HOME', join(root, 'moved'))
  expect(await installService(io)).toBe(0)
  expect(await unit()).toContain('Environment="CODEX_HOME=' + join(root, 'moved') + '"')
})

it('will not use a service directory other users can modify', async () => {
  const dir = dirname(unitPath())
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o777)
  expect(await installService(io)).toBe(2)
  expect(err).toMatch(/permission/i)
  expect(await commands()).toEqual([])
  await noUnit()
})

it('recovers a hard link left when first-install cleanup fails', async () => {
  vi.mocked(rm).mockRejectedValueOnce(new Error(secret))
  expect(await installService(io)).toBe(2)
  const file = await stat(unitPath())
  expect(file.nlink).toBe(2)
  expect(await actions()).toEqual([])
  expect(await installService(io)).toBe(0)
  expect((await stat(unitPath())).ino).toBe(file.ino)
  expect((await stat(unitPath())).nlink).toBe(1)
  expect(await readdir(dirname(unitPath()))).toEqual([UNIT])
  expect(await actions()).toEqual(['daemon-reload', 'enable --now ' + UNIT])
})

it.each([
  'different installation',
  'unrelated link',
  'symlink',
  'unsafe mode',
  'unmarked',
  'extra link',
])('preserves a suspicious bootstrap file (%s)', async (kind) => {
  const dir = dirname(unitPath())
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const id = kind === 'different installation' ? randomUUID() : await installationId(home)
  const stage = await mkdtemp(join(dir, '.nerveagents-' + id + '-'))
  const pending = join(stage, UNIT)
  const other = join(root, 'other')
  const text = kind === 'unmarked' ? secret : await unitMarker(home)
  await writeFile(unitPath(), text, { mode: 0o600 })
  if (kind === 'symlink' || kind === 'unrelated link') {
    await link(unitPath(), other)
    if (kind === 'symlink') await symlink(other, pending)
    else await writeFile(pending, text, { mode: 0o600 })
  } else await link(unitPath(), pending)
  if (kind === 'unsafe mode') await chmod(stage, 0o777)
  if (kind === 'extra link') await link(unitPath(), other)
  const before = await stat(unitPath())
  expect(await installService(io)).toBe(2)
  expect(err).toMatch(/different installation/)
  expect(await commands()).toEqual([])
  expect((await stat(unitPath())).nlink).toBe(before.nlink)
  expect(await readFile(pending, 'utf8')).toBe(text)
})

it.each(['different', 'unset'])(
  'keeps an enabled unit when XDG_CONFIG_HOME is %s',
  async (choice) => {
    const original = process.env.XDG_CONFIG_HOME
    const registered = unitPath()
    expect(await installService(io)).toBe(0)
    vi.stubEnv('STATE', 'inactive')
    vi.stubEnv('XDG_CONFIG_HOME', choice === 'unset' ? undefined : join(root, 'another'))
    const before = await commands()
    expect(await uninstall(io)).toBe(2)
    expect(err).toContain('XDG_CONFIG_HOME')
    expect(await installService(io)).toBe(2)
    expect(await commands()).toEqual(before)
    await access(registered)
    await access(join(home, 'credential'))
    vi.stubEnv('XDG_CONFIG_HOME', original)
    expect(await uninstall(io)).toBe(0)
    await noUnit()
  },
)

it.each(['symlink', 'hardlink'])(
  'will not trust a replaced service location marker (%s)',
  async (kind) => {
    expect(await installService(io)).toBe(0)
    const marker = join(home, '.service-location')
    const saved = await readFile(marker, 'utf8')
    expect(saved.includes(root)).toBe(false)
    // Match the expected length so the size check alone cannot pass this test.
    const name = 'x'.repeat(saved.length)
    const outside = join(home, name)
    await writeFile(outside, saved)
    await rm(marker)
    if (kind === 'symlink') await symlink(name, marker)
    else await link(outside, marker)
    expect(await uninstall(io)).toBe(2)
    expect((await readFile(outside, 'utf8')) === saved).toBe(true)
    await access(join(home, 'credential'))
  },
)

it.each(['selected', 'extra'])(
  'preserves a foreign %s release before removing anything',
  async (kind) => {
    expect(await installService(io)).toBe(0)
    const before = await commands()
    const name = randomUUID()
    const target = join(home, 'releases', name)
    await mkdir(target, { mode: 0o700 })
    await writeFile(join(target, 'other'), 'keep')
    if (kind === 'selected') {
      await rm(join(home, 'current'))
      await symlink('releases/' + name, join(home, 'current'))
    }
    expect(await uninstall(io)).toBe(2)
    expect(await commands()).toEqual(before)
    expect(await readFile(join(target, 'other'), 'utf8')).toBe('keep')
    await access(unitPath())
  },
)

it('allows removing a failed enrollment before any program was selected', async () => {
  await rm(join(home, 'current'))
  await rm(join(home, 'releases'), { recursive: true })
  expect(await uninstall(io)).toBe(0)
  expect(await commands()).toEqual([])
})

it('服务仅回准备就绪后退出，安装命令必须在维护锁释放后复核并报告失败', async () => {
  status
    .mockResolvedValueOnce({ version: '0.1.0', awaitingActivation: true })
    .mockResolvedValue(undefined)
  expect(await installService(io)).toBe(2)
  expect(out).toBe('')
  expect(err).toMatch(/logs/)
  expect(status).toHaveBeenCalledTimes(2)
})
