import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { ConfigError, homeDir, loadConfig } from '../config/config.js'
import { download } from '../service/download.js'
import {
  activate,
  currentRelease,
  InstallationError,
  markRelease,
  withMaintenance,
} from '../service/installation.js'
import { acquireLock, isRunning } from '../service/lock.js'
import { readStatus, requestIdleStop } from '../service/status.js'
import { ownedUnit, runSystemctl, UNIT, verifyUnit } from '../service/systemd.js'
import type { CliIO } from './main.js'

const confirm = () =>
  new InstallationError(
    'The edge program is busy or its status is unknown. Upgrading interrupts running turns. Wait or confirm with nerveagents-edge upgrade --yes.',
  )

// 首次查询是为了避免白下载。下载后由正在运行的程序在同一步内判断是否空闲并停止。
// 单靠第一次查询会打断下载过程中才开始的回合。
async function idle(home: string) {
  const state = await readStatus(home).catch(() => {
    throw confirm()
  })
  if (state?.runningTurns || state?.recovering) throw confirm()
}

async function managed(home: string) {
  if (!(await ownedUnit(home)))
    throw new InstallationError(
      'No managed user service found. Run nerveagents-edge install-service first.',
    )
  await verifyUnit()
}

const activeState = () => runSystemctl('show', '--property=ActiveState', '--value', UNIT)
const inactive = (value: string) => value === 'inactive' || value === 'failed'

// Type=exec 可在新版拿锁前就返回成功。若程序随即崩溃，systemd 正等着重试，
// 只在回退本次新版时取消。持锁复查，避免把已经启动的另一个实例当成待重启任务。
async function cancelRestart(home: string, failed: string) {
  const pending = async () =>
    (await runSystemctl('show', '--property=SubState', '--value', UNIT)) === 'auto-restart'
  if (!(await pending())) throw confirm()
  const release = await acquireLock(home)
  try {
    await managed(home)
    if ((await currentRelease(home)) !== failed || !(await pending())) throw confirm()
    await runSystemctl('stop', UNIT)
  } finally {
    await release()
  }
}

// false 表示答复丢失，进程已释放运行锁，服务可能还在收尾。只恢复，不升级。
async function stop(home: string, yes: boolean, failed?: string): Promise<boolean> {
  await managed(home)
  if ((await isRunning(home)) && (await activeState()) !== 'active')
    throw new InstallationError('Stop the manually started program before upgrading this service.')
  if (yes) {
    await runSystemctl('stop', UNIT)
    return true
  }
  const state = await requestIdleStop(home).catch(() => 'unknown')
  if (state === 'busy') throw confirm()
  if (state === 'unknown') {
    if (await isRunning(home)) throw confirm()
    return false
  }
  if (state === 'absent') {
    if (await isRunning(home)) throw confirm()
    const active = await activeState()
    if (inactive(active)) return true
    if (!failed || active !== 'activating') throw confirm()
    await cancelRestart(home, failed)
  }
  // stopped 表示程序已经主动关闭。绝不能再发 stop，它可能会打断刚启动的另一个实例。
  return true
}

// 运行锁释放比 systemd 完成服务收尾稍早。只观察，不会终止新进程。
async function waitForInactive(home: string) {
  const until = performance.now() + 40000
  while (!inactive(await activeState())) {
    if ((await isRunning(home)) || performance.now() >= until) throw confirm()
    await wait(100)
  }
}

async function switchRelease(home: string, target: string) {
  await waitForInactive(home)
  const release = await acquireLock(home)
  try {
    await managed(home)
    await activate(home, target)
  } finally {
    await release()
  }
}

// systemctl start 成功不代表 Node 已经能运行。等到服务能回答状态查询再报成功。
async function start(home: string, version?: string) {
  await runSystemctl('start', UNIT)
  const until = performance.now() + 15000
  do {
    const status = await readStatus(home).catch(() => undefined)
    if (status) {
      if (!version || status.version === version) return
      break
    }
    await wait(100)
  } while (performance.now() < until)
  throw new InstallationError('The restarted service did not report the expected version.')
}

async function replace(home: string, old: string, next: string, version: string, yes: boolean) {
  const confirmed = await stop(home, yes)
  try {
    if (!confirmed) {
      await waitForInactive(home)
      throw confirm()
    }
    await switchRelease(home, next)
    await start(home, version)
  } catch {
    try {
      const selected = await currentRelease(home)
      if (selected === next) {
        // 即使升级时传了 --yes，也没有确认中断新版本刚接到的回合。
        await stop(home, false, next)
        await switchRelease(home, old)
      } else if (selected !== old || (await isRunning(home))) {
        throw confirm()
      }
      await managed(home)
      await start(home)
    } catch {
      throw new InstallationError(
        'Could not verify recovery. The previous release is retained. Check nerveagents-edge status and the user service before retrying.',
      )
    }
    throw new InstallationError(
      'Could not complete the upgrade. The previous release is running again. Check the service logs.',
    )
  }
}

async function install(home: string, yes: boolean) {
  const old = await currentRelease(home)
  await managed(home)
  if (!yes) await idle(home)
  const config = await loadConfig(home)
  const temp = await mkdtemp(join(home, '.upgrade-'))
  const next = 'releases/' + randomUUID()
  const dir = join(home, next)
  try {
    await mkdir(dir, { mode: 0o700 })
    const version = await download(config.serverUrl, temp, dir)
    await markRelease(home, next)
    await replace(home, old, next, version, yes)
    await rm(join(home, old), { recursive: true, force: true })
    return version
  } finally {
    // 恢复也失败时不删除 current 可能指向的目录。
    if ((await currentRelease(home)) === old) await rm(dir, { recursive: true, force: true })
    await rm(temp, { recursive: true, force: true })
  }
}

export async function upgrade(io: CliIO, yes: boolean): Promise<number> {
  const home = homeDir(process.env)
  try {
    const version = await withMaintenance(home, () => install(home, yes))
    io.stdout('NerveAgents Edge ' + version + ' is running.\n')
    return 0
  } catch (error) {
    const message =
      error instanceof InstallationError || error instanceof ConfigError
        ? error.message
        : 'Check the release package, installation permissions, and available disk space.'
    io.stderr('Upgrade incomplete. ' + message + '\n')
    return 2
  }
}
