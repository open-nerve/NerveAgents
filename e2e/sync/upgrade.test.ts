import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readlinkSync, rmSync, watch, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, test, vi } from 'vitest'
import { currentRelease, installInitial } from '../../edge/src/service/installation.js'
import { isRunning } from '../../edge/src/service/lock.js'
import { readStatus } from '../../edge/src/service/status.js'
import { unitMarker } from '../../edge/src/service/systemd.js'
import { writeHome } from '../../edge/test/edge-helpers.js'
import { machineSnapshot, writeLegacyMachine } from '../../edge/test/service/upgrade-cases.js'

const hook = fileURLToPath(new URL('../helpers/upgrade-fault.mjs', import.meta.url))
const candidate = fileURLToPath(new URL('../dist/browser/edge/', import.meta.url))
const entry = fileURLToPath(new URL('../../edge/dist/cli.js', import.meta.url))
const exec = promisify(execFile)
const events = async (root: string) =>
  (await readFile(join(root, 'events'), 'utf8')).trim().split('\n')

async function machine(root: string, serverUrl: string) {
  const home = join(root, 'edge')
  const missing = join(root, 'absent')
  await writeHome({
    home,
    serverUrl,
    machineId: 'm',
    credential: randomUUID(),
    allowedRoots: [home],
    idleMinutes: 10,
    insecure: true,
    codex: { cliPath: missing, adapterCommand: [missing] },
  })
  const path = await writeLegacyMachine(home, 'm')
  // 两个会话待发 3+1 条。原版恢复时应追加提示和结尾，不能把原来的 6 分给提示。
  const live = join(path, 'spool', 'live.jsonl')
  const text = (await readFile(live, 'utf8')).trim().split('\n').slice(0, 2)
  await writeFile(live, text.join('\n') + '\n')
  const turn = join(path, 'turns', 'live.json')
  const previous = JSON.parse(await readFile(turn, 'utf8'))
  await writeFile(turn, JSON.stringify({ ...previous, pendingApprovals: [] }) + '\n')
  return path
}

async function verifyWrites(dir: string) {
  const rows = async (name: string) =>
    (await readFile(join(dir, 'spool', name + '.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => JSON.parse(line))
  expect(await rows('live')).toMatchObject([
    {
      seq: 6,
      turnId: 'open',
      kind: 'agent_message',
      nativeId: 'fragment',
      body: { text: '样本-m' },
    },
    { seq: 7, turnId: 'open', kind: 'notice', body: { code: 'dir_not_found' } },
    { seq: 8, turnId: 'open', kind: 'turn_end', body: { reason: 'interrupted' } },
  ])
  expect(await rows('tail')).toMatchObject([
    { seq: 13, kind: 'approval_requested', body: { approvalId: 'granted' } },
    { seq: 14, kind: 'approval_resolved', body: { approvalId: 'granted', optionId: 'once' } },
    { seq: 15, kind: 'turn_end', body: { reason: 'completed' } },
  ])
}

async function tools(root: string) {
  const bin = join(root, 'tools')
  await mkdir(bin)
  for (const name of ['gzip', 'tar']) await symlink('/usr/bin/' + name, join(bin, name))
  // 私有 PATH 没有宿主的服务命令。start 由本测试的父进程执行，以便精确追踪和回收。
  const unit = join(root, 'config/systemd/user/nerveagents-edge.service')
  await writeFile(
    join(bin, 'systemctl'),
    `#!/bin/sh
set -eu
case "$2:$3" in
  show:--property=FragmentPath) echo "$UNIT";;
  show:--property=DropInPaths) ;;
  show:--property=ActiveState) if [ -f "$HOME/active" ]; then echo active; else echo inactive; fi;;
  start:nerveagents-edge.service) : >"$HOME/start";;
  *) exit 1;;
esac
`,
    { mode: 0o700 },
  )
  return {
    PATH: bin,
    HOME: root,
    CODEX_HOME: join(root, 'codex'),
    XDG_CONFIG_HOME: join(root, 'config'),
    UNIT: unit,
    NERVEAGENTS_HOME: join(root, 'edge'),
    TMPDIR: tmpdir(),
  }
}
type Env = Awaited<ReturnType<typeof tools>> & { FAULT?: string }
function launch(env: Env, args: string[], timeout = 70_000) {
  const child = spawn(process.execPath, args, {
    env,
    cwd: env.HOME,
    stdio: 'ignore',
    timeout,
    killSignal: 'SIGKILL',
  })
  const result = once(child, 'close').then(([code]) => code as number | null)
  return {
    result,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await result
    },
  }
}

async function ready(home: string, version: string) {
  await vi.waitFor(
    async () => {
      const status = await readStatus(home)
      expect(status?.awaitingActivation).toBeUndefined()
      expect(status).toMatchObject({
        version,
        runningTurns: 0,
        recovering: false,
        waitingRecords: 6,
        damaged: { spool: 0, commands: 0, turns: 0 },
      })
    },
    { timeout: 15_000 },
  )
}

async function distribute(pack?: Buffer) {
  const calls: string[] = []
  let connections = 0
  const sha256 = pack && (await readFile(join(candidate, 'package.sha256'), 'utf8')).trim()
  const server = createServer((req, res) => {
    if (!pack || req.method !== 'GET' || req.headers.authorization || req.headers.cookie)
      return res.writeHead(400).end()
    if (req.url === '/edge/version') {
      calls.push('version')
      return res.end(JSON.stringify({ version: '0.1.1', sha256 }))
    }
    if (req.url === '/edge/package.tgz') {
      calls.push('archive')
      return res.end(pack)
    }
    res.writeHead(404).end()
  })
  server.on('upgrade', (_, socket) => {
    connections++
    socket.destroy()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    calls,
    connections: () => connections,
    async close() {
      server.close()
      await once(server, 'close')
    },
  }
}

test('V03 合成首版待发 4 条，迁移后追加 7 和 8，重启不重复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'old-'))
  const server = await distribute()
  try {
    const path = await machine(root, server.url)
    const env = await tools(root)
    for (let i = 0; i < 2; i++) {
      const service = launch(env, [entry, 'run'])
      try {
        await ready(env.NERVEAGENTS_HOME, '0.1.1')
      } finally {
        await service.stop()
      }
      expect(await service.result).toBe(0)
      await verifyWrites(join(path, 'v2'))
    }
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

function manager(env: Env, old: string) {
  const active = join(env.HOME, 'active')
  const start = join(env.HOME, 'start')
  const current = join(env.NERVEAGENTS_HOME, 'current')
  const starts: string[] = []
  const programs: ReturnType<typeof launch>[] = []
  let fault = ''
  let overlap = false
  const watcher = watch(env.HOME, (_, name) => {
    if (name !== 'start' || !existsSync(start)) return
    rmSync(start)
    if (existsSync(active)) {
      overlap = true
      return
    }
    const target = readlinkSync(current)
    starts.push(target)
    writeFileSync(active, '')
    const args = target === old ? [] : ['--import', hook]
    const child = launch({ ...env, FAULT: fault }, [...args, join(current, 'dist/cli.js'), 'run'])
    programs.push(child)
    void child.result.then(() => rmSync(active, { force: true }))
  })
  return {
    starts,
    programs,
    async upgrade(mode: string) {
      fault = mode
      const vars = { ...env, FAULT: fault, OLD_RELEASE: old }
      const cli = launch(vars, ['--import', hook, join(current, 'dist/cli.js'), 'upgrade'])
      const code = await cli.result
      expect(overlap).toBe(false)
      return code
    },
    async close() {
      watcher.close()
      await Promise.all(programs.map((p) => p.stop()))
    },
  }
}

const faults = [
  'normal',
  'not-ready',
  'truncated',
  'mismatch',
  'retry',
  'late-reply',
  'late-unlock',
  'busy',
  'before-retire',
  'sync-retire',
]
if (process.env['NA_TEST_UPGRADE'] === '1')
  test.each(faults)(
    'V03 实际旧程序选择 %s',
    async (fault) => {
      const original = process.env['OLD_BUILD_DIR']
      if (!original) throw new Error('Missing original build')
      const pack = await readFile(join(candidate, 'package.tgz'))
      const root = await mkdtemp(join(tmpdir(), 'upgrade-'))
      const server = await distribute(pack)
      let services: ReturnType<typeof manager> | undefined
      try {
        const env = await tools(root)
        const home = env.NERVEAGENTS_HOME
        const source = join(root, 'source')
        await mkdir(source)
        await exec('/usr/bin/tar', ['-xzf', join(original, 'edge/package.tgz'), '-C', source], {
          env,
        })
        await installInitial(home, source)
        const old = await currentRelease(home)
        await mkdir(join(env.UNIT, '..'), { recursive: true })
        await writeFile(env.UNIT, await unitMarker(home))
        const path = await machine(root, server.url)
        let before = await machineSnapshot(path)
        services = manager(env, old)
        const rollback = ['not-ready', 'truncated', 'mismatch', 'retry'].includes(fault)
        const activate = ['normal', 'sync-retire', 'retry'].includes(fault)
        const started = process.hrtime.bigint()
        const code = await services.upgrade(fault === 'retry' ? 'mismatch' : fault)
        const finished = process.hrtime.bigint()
        if (['not-ready', 'truncated', 'late-reply', 'late-unlock'].includes(fault)) {
          const requested = BigInt(await readFile(join(root, 'stop-at'), 'utf8'))
          const waitMs = Math.round(Number(requested - started) / 1e6)
          const stopMs = Math.round(Number(finished - requested) / 1e6)
          // 只设真实旧命令的等待下界，留出计时器的取整差异。不能靠提前退出满足拒绝条件。
          if (fault.startsWith('late-'))
            expect(stopMs).toBeGreaterThanOrEqual(fault === 'late-reply' ? 1990 : 39990)
          else expect(waitMs).toBeGreaterThanOrEqual(15000)
          process.stdout.write(JSON.stringify({ fault, waitMs, stopMs }) + '\n')
        }
        expect(code).toBe(fault === 'normal' ? 0 : fault === 'before-retire' ? 97 : 2)
        expect(server.calls).toEqual(['version', 'archive'])
        const target = services.starts[0]!
        expect(target).toBeTruthy()
        expect(target).not.toBe(old)
        const trace = await events(root)
        expect(trace[0]).toBe(fault === 'not-ready' ? 'blocked' : 'ready 4')
        if (rollback || !activate) {
          expect(existsSync(join(home, 'machines', '.generation-m.json'))).toBe(false)
          expect(
            (await readFile(join(home, old, 'dist/cli.js'))).equals(
              await readFile(join(source, 'dist/cli.js')),
            ),
          ).toBe(true)
        }
        if (rollback) {
          expect(trace).toEqual([trace[0], 'stop', 'stopping'])
          expect(await currentRelease(home)).toBe(old)
          expect(services.starts).toEqual([target, old])
          expect(await services.programs[0]!.result).toBe(0)
          await ready(home, '0.1.0')
          expect(await readdir(join(home, 'releases'))).toHaveLength(1)
          await verifyWrites(path)
          if (fault !== 'retry') return
          before = await machineSnapshot(path)
          expect(await services.upgrade('normal')).toBe(0)
          expect(server.calls).toEqual(['version', 'archive', 'version', 'archive'])
          expect(await events(root)).toEqual([...trace, 'ready 6'])
          expect(services.starts).toHaveLength(3)
          expect(services.starts.at(-1)).not.toBe(target)
          expect(await services.programs[1]!.result).toBe(0)
        } else {
          expect(services.starts).toEqual([target])
          if (fault === 'busy' || fault.startsWith('late-')) expect(trace).toContain('stop')
          if (fault === 'late-unlock') expect(trace).toContain('holding-lock')
          if (fault.endsWith('-retire')) expect(trace).toContain(fault)
        }
        const selected = await currentRelease(home)
        expect(selected).toBe(services.starts.at(-1))
        expect(selected).not.toBe(old)
        expect((await readFile(join(home, selected, 'RELEASE'), 'utf8')).trim()).toBe('0.1.1')
        const latest = services.programs.at(-1)!
        if (!activate) {
          expect(await latest.result).toBe(fault.startsWith('late-') ? 0 : 2)
          expect(existsSync(join(home, 'machines', '.generation-m.json'))).toBe(false)
          expect(await isRunning(home)).toBe(false)
          expect(await isRunning(home, 'manage')).toBe(false)
          expect(server.connections()).toBe(0)
          expect(await readdir(join(home, 'releases'))).toHaveLength(2)
          expect(existsSync(join(home, old))).toBe(true)
          expect(await machineSnapshot(path)).toEqual(before)
          return
        }
        await ready(home, '0.1.1')
        await verifyWrites(join(path, 'v2'))
        expect(await readdir(join(home, 'releases'))).toHaveLength(1)
        expect(existsSync(join(home, old))).toBe(false)
        const parent = join(home, 'machines')
        const stage = JSON.parse(await readFile(join(parent, '.generation-m.json'), 'utf8'))
        expect(stage.phase).toBe('active')
        expect(await machineSnapshot(join(parent, '.retained-m-' + stage.generation))).toEqual(
          before,
        )
        await latest.stop()
        expect(await latest.result).toBe(0)
        // 即使另行执行首版程序，也不能把原队列打开或产生新记录。
        const snapshot = await machineSnapshot(parent)
        const connections = server.connections()
        const stale = launch(env, [join(source, 'dist/cli.js'), 'run'], 12_000)
        expect(await stale.result).toBe(2)
        expect(server.connections()).toBe(connections)
        expect(await machineSnapshot(parent)).toEqual(snapshot)
      } finally {
        await services?.close()
        await server.close()
        await rm(root, { recursive: true, force: true })
      }
    },
    160_000,
  )
