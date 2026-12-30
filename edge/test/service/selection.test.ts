import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { beforeAll, afterAll, afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { runCli } from '../../src/cli/main.js'
import { unitPath, unitMarker } from '../../src/service/systemd.js'
import pkg from '../../package.json' with { type: 'json' }
import {
  activate,
  currentRelease,
  installationId,
  installInitial,
} from '../../src/service/installation.js'
import { acquireLock, isRunning } from '../../src/service/lock.js'
import * as status from '../../src/service/status.js'
import { readStatus, requestIdleStop } from '../../src/service/status.js'
import { doAll, endPrograms, patient, startProgram, writeHome } from '../edge-helpers.js'
import { startCenter, cleanup as endCenters } from '../link/helpers.js'
import { expectLegacyUpload, machineSnapshot, writeLegacyMachine } from './upgrade-cases.js'

const exec = promisify(execFile)
let top: string
beforeAll(async () => {
  top = await realpath(await mkdtemp(join(tmpdir(), 'na-selection-')))
  await exec(process.execPath, ['scripts/pack.mjs', '--out-dir', top])
  await mkdir(join(top, 'source'))
  await exec('/usr/bin/tar', ['-xzf', join(top, 'package.tgz'), '-C', join(top, 'source')])
}, 60_000)
afterAll(() => rm(top, { recursive: true, force: true }))
afterEach(() =>
  doAll(
    endPrograms,
    endCenters,
    () => vi.unstubAllEnvs(),
    () => vi.unstubAllGlobals(),
  ),
)

// 实际运行打包的程序，独立管理锁复现旧命令选择程序、等待应答和移走旧程序的顺序。
async function fixture() {
  const root = await mkdtemp(join(top, 'private-'))
  const home = join(root, 'edge')
  vi.stubEnv('HOME', root)
  vi.stubEnv('NERVEAGENTS_HOME', home)
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'config'))
  vi.stubEnv('CODEX_HOME', join(root, 'codex'))
  await installInitial(home, join(top, 'source'))
  const old = await currentRelease(home)
  const target = 'releases/' + randomUUID()
  const next = join(home, target)
  await cp(join(home, old), next, { recursive: true })
  await writeFile(
    join(next, '.nerveagents-release'),
    (await installationId(home)) + ' ' + target + '\n',
  )
  const center = await startCenter()
  const absent = join(root, 'no-cli')
  await writeHome({
    home,
    serverUrl: center.url,
    machineId: 'm1',
    credential: randomUUID(),
    allowedRoots: [home],
    idleMinutes: 10,
    insecure: true,
    codex: { cliPath: absent, adapterCommand: [absent] },
  })
  const machine = await writeLegacyMachine(home, 'm1')
  const before = await machineSnapshot(machine)
  const release = await acquireLock(home, 'manage')
  onTestFinished(release)
  await activate(home, old, target)
  const cli = join(next, 'dist', 'cli.js')
  const start = (args: string[] = []) => startProgram(cli, home, args)
  const ready = (waitingRecords = 5) =>
    vi.waitFor(async () => {
      expect(await readStatus(home)).toMatchObject({
        version: pkg.version,
        recovering: false,
        link: 'connecting',
        waitingRecords,
        runningTurns: 0,
      })
    }, patient)
  const retire = () => rename(join(home, old), join(root, 'removed'))
  const confirm = () => startProgram(cli, home, [], ['--confirm-upgrade'])
  return {
    root,
    home,
    old,
    next,
    target,
    confirm,
    start,
    machine,
    before,
    release,
    ready,
    retire,
    center,
  }
}

it('安装器移走旧程序后退出，重新同步并核实新版后才恢复和联网', async () => {
  const s = await fixture()
  const program = s.start()
  await s.ready()
  expect(await machineSnapshot(s.machine)).toEqual(s.before)
  await s.retire()
  await s.release()
  const peer = await s.center.online()
  peer.send({ type: 'commands_pending', commandIds: ['started', 'finished', 'unseen'] })
  await peer.heard('commands_state')
  expectLegacyUpload(peer.received, 'm1')
  peer.cut()
  program.child.kill('SIGTERM')
  expect(await program.exited).toEqual([0, null])
}, 30_000)

it.each(['previous', 'current', 'bytes', 'unknown', 'machine', 'no reply'])(
  '安装器提前释锁时不能凭锁生效 %s',
  async (fault) => {
    const s = await fixture()
    if (fault === 'unknown') await s.retire()
    const program = s.start()
    if (fault === 'unknown') {
      expect(await program.exited).toEqual([2, null])
      expect(await readdir(join(s.home, 'machines'))).toEqual(['m1'])
      return
    }
    if (fault === 'no reply') {
      await vi.waitFor(async () => expect(await isRunning(s.home)).toBe(true), patient)
      await vi.waitFor(async () => {
        const dir = join(s.home, 'machines')
        const stage = (await readdir(dir)).find((n) => n.startsWith('.retained-'))
        expect(await readFile(join(dir, stage!, '.complete'), 'utf8')).toBeTruthy()
      }, patient)
    } else await s.ready()
    if (fault === 'machine') {
      const config = join(s.home, 'config.json')
      await writeFile(
        config,
        (await readFile(config, 'utf8')).replace('"machineId":"m1"', '"machineId":"m2"'),
      )
    }
    if (fault === 'current') await activate(s.home, s.target, s.old)
    if (fault === 'bytes') await writeFile(join(s.next, 'dist', 'checkdir-child.js'), 'changed')
    if (!['previous', 'unknown', 'current'].includes(fault)) await s.retire()
    await s.release()
    if (fault === 'machine')
      await vi.waitFor(() => expect(program.child.exitCode).not.toBeNull(), { timeout: 3000 })
    expect(await program.exited).toEqual([2, null])
    expect(await machineSnapshot(s.machine)).toEqual(s.before)
  },
  30_000,
)

it('就绪版本未被接受，先回复 stopping 并释运行锁，不等维护锁', async () => {
  const s = await fixture()
  const program = s.start()
  await s.ready()
  expect(await requestIdleStop(s.home)).toBe('stopped')
  expect(await program.exited).toEqual([0, null])
  expect(await isRunning(s.home)).toBe(false)
  expect(await machineSnapshot(s.machine)).toEqual(s.before)
}, 45_000)

it('接近 16 MiB 的旧会话在旧安装器窗口内完成准备，停止后保留全部源文件', async () => {
  const s = await fixture()
  const body = { text: 'x'.repeat(1023 * 1024) }
  const lines = Array.from({ length: 16 }, (_, i) =>
    JSON.stringify({
      seq: i + 1,
      kind: 'agent_message',
      nativeId: 'm' + i,
      turnId: 't',
      at: '2026-12-30T00:00:00.000Z',
      body,
    }),
  )
  await writeFile(
    join(s.machine, 'spool', 'large.jsonl'),
    ['{"version":1,"next":1}', ...lines, ''].join('\n'),
    { mode: 0o600 },
  )
  const before = await machineSnapshot(s.machine)
  const at = performance.now()
  const program = s.start()
  await s.ready(21)
  expect(performance.now() - at).toBeLessThan(15000)
  expect(await requestIdleStop(s.home)).toBe('stopped')
  expect(await program.exited).toEqual([0, null])
  expect(await machineSnapshot(s.machine)).toEqual(before)
}, 60_000)

it('准备卡在文件写入超过旧命令的 15 秒期限，停止仍在 2 秒内应答，40 秒内释锁', async () => {
  const s = await fixture()
  const hook = join(s.root, 'pause.mjs')
  const marker = join(s.root, 'paused')
  await writeFile(
    hook,
    `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { once } from 'node:events'
    const write=fs.writeFile
    fs.writeFile=async (path,data,opts)=>{
      if(String(path).endsWith('/v2/spool/live.jsonl')){
        await write(${JSON.stringify(marker)},'paused')
        if(!opts.signal.aborted)await once(opts.signal,'abort')
        opts.signal.throwIfAborted()
      }
      return write(path,data,opts)
    }
    syncBuiltinESMExports()
  `,
  )
  const program = s.start(['--import', hook])
  await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toBe('paused'), patient)
  const start = performance.now()
  do {
    await expect(readStatus(s.home)).rejects.toThrow(/status/)
    await new Promise((resolve) => setTimeout(resolve, 100))
  } while (performance.now() - start < 15_000)
  const at = performance.now()
  // requestIdleStop 使用首版相同的 2 秒应答上限和 40 秒释锁上限。
  expect(await requestIdleStop(s.home)).toBe('stopped')
  expect(await program.exited).toEqual([0, null])
  expect(performance.now() - at).toBeLessThan(40_000)
  expect(await machineSnapshot(s.machine)).toEqual(s.before)
}, 70_000)

it('旧命令读到截断的就绪答复后仍可要求空闲停止，不能恢复或生效', async () => {
  const s = await fixture()
  const hook = join(s.root, 'truncate.mjs')
  const marker = join(s.root, 'truncated')
  await writeFile(
    hook,
    `
    import { Socket } from 'node:net'
    import { writeFileSync } from 'node:fs'
    const end=Socket.prototype.end
    Socket.prototype.end=function(data,...rest){
      if(typeof data==='string'&&data.includes('"awaitingActivation":true')){
        writeFileSync(${JSON.stringify(marker)},'yes')
        data=data.slice(0,8)
      }
      return end.call(this,data,...rest)
    }
  `,
  )
  const program = s.start(['--import', hook])
  await vi.waitFor(async () => {
    await expect(readStatus(s.home)).rejects.toThrow(/status/)
    expect(await readFile(marker, 'utf8')).toBe('yes')
  }, patient)
  expect(await requestIdleStop(s.home)).toBe('stopped')
  expect(await program.exited).toEqual([0, null])
  expect(await machineSnapshot(s.machine)).toEqual(s.before)
}, 45_000)

it('首次托管升级已辨认原程序，缺少旧机器根时禁止报告空队列就绪', async () => {
  const s = await fixture()
  await rename(s.machine, s.machine + '.kept')
  const program = s.start()
  await vi.waitFor(async () => {
    if (program.child.exitCode === null) expect(await readStatus(s.home)).toBeDefined()
  }, patient)
  expect(program.child.exitCode).toBe(2)
  expect(await readdir(join(s.home, 'machines'))).toEqual(['m1.kept'])
  expect(await machineSnapshot(s.machine + '.kept')).toEqual(s.before)
}, 30_000)

it('初次安装尚无旧程序和机器数据，放锁后使用新根启动', async () => {
  const s = await fixture()
  await s.retire()
  await rename(s.machine, join(s.root, 'external'))
  const program = s.start()
  await s.ready(0)
  await s.release()
  const peer = await s.center.online()
  peer.cut()
  program.child.kill('SIGTERM')
  expect(await program.exited).toEqual([0, null])
  expect(await readdir(join(s.machine, 'v2', 'spool'))).toEqual([])
}, 30_000)

async function verifyFirstConnection(
  s: Awaited<ReturnType<typeof fixture>>,
  program: ReturnType<typeof startProgram>,
) {
  const peer = await Promise.race([
    s.center.online(),
    program.exited.then(() => {
      throw Error('service exited before joining')
    }),
  ])
  peer.send({ type: 'commands_pending', commandIds: ['started', 'finished', 'unseen'] })
  await peer.heard('commands_state')
  expectLegacyUpload(peer.received, 'm1')
  peer.cut()
  program.child.kill('SIGTERM')
  expect(await program.exited).toEqual([0, null])
}

it('旧程序已移走，新服务在写切换记录前被杀，只能停服明确确认后继续', async () => {
  const s = await fixture()
  const first = s.start()
  await s.ready()
  await s.retire()
  first.child.kill('SIGKILL')
  expect(await first.exited).toEqual([null, 'SIGKILL'])
  await s.release()
  const tools = await privateTools(s.root)
  await privateService(s.home, tools, 'inactive')
  const automatic = s.start()
  expect(await automatic.exited).toEqual([2, null])
  expect(automatic.stderr()).toContain('run --confirm-upgrade')
  expect(await machineSnapshot(s.machine)).toEqual(s.before)
  await verifyFirstConnection(s, s.confirm())
  const parent = join(s.home, 'machines')
  const before = await machineSnapshot(parent)
  expect(await s.confirm().exited).toEqual([2, null])
  expect(await machineSnapshot(parent)).toEqual(before)
}, 30_000)

async function privateTools(root: string) {
  const tools = join(root, 'tools')
  await mkdir(tools)
  for (const name of ['tar', 'gzip']) await symlink(join('/usr/bin', name), join(tools, name))
  vi.stubEnv('PATH', tools)
  return tools
}

async function privateService(home: string, tools: string, state: 'active' | 'inactive') {
  await mkdir(join(unitPath(), '..'), { recursive: true })
  await writeFile(unitPath(), await unitMarker(home))
  await writeFile(
    join(tools, 'systemctl'),
    '#!/bin/sh\ncase "$3" in\n *FragmentPath*) echo "$UNIT_PATH";;\n *ActiveState*) echo "$UNIT_ACTIVE";;\nesac\n',
    { mode: 0o700 },
  )
  vi.stubEnv('UNIT_PATH', unitPath())
  vi.stubEnv('UNIT_ACTIVE', state)
}

it.each(['previous', 'maintenance', 'absent', 'record', 'unit'])(
  '明确恢复也不得绕过原程序、停服和代次检查 %s',
  async (fault) => {
    const s = await fixture()
    const tools = await privateTools(s.root)
    if (fault !== 'previous') await s.retire()
    if (fault !== 'maintenance') await s.release()
    if (fault === 'absent') await rename(s.machine, s.machine + '.kept')
    if (fault === 'record')
      await writeFile(join(s.home, 'machines', '.generation-m1.json'), '{}', { mode: 0o600 })
    if (fault === 'unit') await privateService(s.home, tools, 'active')
    const parent = join(s.home, 'machines')
    const before = await machineSnapshot(parent)
    const program = s.confirm()
    expect(await program.exited).toEqual([2, null])
    expect(program.stderr()).not.toMatch(/Invalid arguments/)
    expect(await machineSnapshot(parent)).toEqual(before)
  },
  30_000,
)

async function manual() {
  const s = await fixture()
  await s.retire()
  await s.release()
  await privateTools(s.root)
  const blob = await readFile(join(top, 'package.tgz'))
  const sha256 = (await readFile(join(top, 'package.sha256'), 'utf8')).trim().split(' ')[0]
  const fetch = vi.fn(async (url: string) =>
    url.endsWith('/version') ? Response.json({ version: pkg.version, sha256 }) : new Response(blob),
  )
  vi.stubGlobal('fetch', fetch)
  const io = { stdout: vi.fn(), stderr: vi.fn() }
  const install = () => runCli(['upgrade', '--manual', '--yes'], io)
  return { ...s, fetch, io, install }
}

it('已接入且从未注册服务，停机手动升级校验包、转换数据后再由所选程序运行', async () => {
  const s = await manual()
  expect(await s.install()).toBe(0)
  expect(s.io.stderr).not.toHaveBeenCalled()
  expect(s.io.stdout).toHaveBeenCalledWith(expect.stringContaining('nerveagents-edge run'))
  const selected = await currentRelease(s.home)
  expect(selected).not.toBe(s.target)
  expect(await readdir(join(s.home, 'releases'))).toHaveLength(1)
  const before = await machineSnapshot(join(s.home, 'machines'))
  expect(await s.install()).toBe(0)
  const again = await currentRelease(s.home)
  expect(again).not.toBe(selected)
  expect(await machineSnapshot(join(s.home, 'machines'))).toEqual(before)
  await verifyFirstConnection(s, startProgram(join(s.home, again, 'dist', 'cli.js'), s.home))
}, 30_000)

it.each(['registered', 'running', 'location', 'other release', 'missing', 'corrupt'])(
  '停机手动升级拒绝不明确的来源或状态 %s',
  async (fault) => {
    const s = await manual()
    if (fault === 'running') onTestFinished(await acquireLock(s.home))
    if (fault === 'location') await writeFile(join(s.home, '.service-location'), 'unknown')
    if (fault === 'registered') {
      await mkdir(join(unitPath(), '..'), { recursive: true })
      await writeFile(unitPath(), await unitMarker(s.home))
    }
    if (fault === 'other release') await mkdir(join(s.home, 'releases', randomUUID()))
    if (fault === 'missing') await rename(s.machine, s.machine + '.kept')
    if (fault === 'corrupt') await writeFile(join(s.machine, 'spool', 'live.jsonl'), '{}')
    const parent = join(s.home, 'machines')
    const before = await machineSnapshot(parent)
    const source = fault === 'missing' ? s.machine + '.kept' : s.machine
    const original = await machineSnapshot(source)
    expect(await s.install()).toBe(2)
    expect(await machineSnapshot(source)).toEqual(original)
    expect(s.io.stderr).toHaveBeenCalledWith(expect.stringContaining('Upgrade incomplete'))
    if (!['missing', 'corrupt'].includes(fault)) expect(s.fetch).not.toHaveBeenCalled()
    expect(await currentRelease(s.home)).toBe(s.target)
    if (fault !== 'corrupt') expect(await machineSnapshot(parent)).toEqual(before)
  },
  30_000,
)

it('首次安装返回准备就绪，但放锁后二次验包失败，安装命令和服务都必须失败', async () => {
  const s = await fixture()
  await s.retire()
  await s.release()
  await rename(s.machine, join(s.root, 'external'))
  const tools = await privateTools(s.root)
  await writeFile(join(s.root, 'no-cli'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  vi.stubEnv('UNIT_PATH', unitPath())
  await writeFile(
    join(tools, 'systemctl'),
    `#!/bin/sh
 case "$2" in
   enable) > "$HOME/enabled";;
   show) case "$3" in
     *FragmentPath*) if [ -f "$UNIT_PATH" ];then echo "$UNIT_PATH";fi;;
     *ActiveState*) if [ -f "$HOME/enabled" ];then echo active;else echo inactive;fi;;
   esac;;
 esac
 `,
    { mode: 0o700 },
  )
  await writeFile(join(tools, 'loginctl'), '#!/bin/sh\necho yes\n', { mode: 0o700 })
  const read = status.readStatus
  let checked = false
  const hook = vi.spyOn(status, 'readStatus').mockImplementation(async (home) => {
    const result = await read(home)
    if (!checked && result?.awaitingActivation) {
      checked = true
      await writeFile(join(s.next, 'dist', 'checkdir-child.js'), 'changed')
    }
    return result
  })
  onTestFinished(() => hook.mockRestore())
  const io = { stdout: vi.fn(), stderr: vi.fn() }
  const installer = runCli(['install-service'], io)
  await vi.waitFor(
    async () => expect(await readFile(join(s.root, 'enabled'), 'utf8')).toBe(''),
    patient,
  )
  const program = s.start()
  expect(await installer).toBe(2)
  expect(checked).toBe(true)
  expect(await program.exited).toEqual([2, null])
  expect(io.stdout).not.toHaveBeenCalled()
  expect(io.stderr).toHaveBeenCalledWith(expect.stringContaining('Service installation incomplete'))
  expect(await machineSnapshot(join(s.root, 'external'))).toEqual(s.before)
}, 30_000)
