import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import pkg from '../../package.json' with { type: 'json' }
import { setTimeout as wait } from 'node:timers/promises'
import { ConfigError, homeDir, loadConfig } from '../config/config.js'
import { download } from '../service/download.js'
import {
  activate,
  currentRelease,
  InstallationError,
  installRelease,
  manualCandidate,
  withMaintenance,
} from '../service/installation.js'
import { acquireLock, isRunning } from '../service/lock.js'
import { waitForActive } from '../service/ready.js'
import { readStatus, requestIdleStop } from '../service/status.js'
import { activateGeneration, prepareGeneration } from '../store/generation.js'
import { checkStopped, ownedUnit, runSystemctl, UNIT, verifyUnit } from '../service/systemd.js'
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
  if (state?.waitingRecords)
    throw new InstallationError(
      'Some records still await confirmation. Check the connection and wait for the queue to empty before upgrading.',
    )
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

async function switchRelease(home: string, expected: string, target: string) {
  await waitForInactive(home)
  const release = await acquireLock(home)
  try {
    await managed(home)
    await activate(home, expected, target)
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
    await switchRelease(home, old, next)
    await start(home, version)
  } catch {
    try {
      const selected = await currentRelease(home)
      if (selected === next) {
        // 即使升级时传了 --yes，也没有确认中断新版本刚接到的回合。
        await stop(home, false, next)
        await switchRelease(home, next, old)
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
  return installRelease(
    home,
    old,
    async (temp, dir) => {
      await mkdir(dir, { mode: 0o700 })
      return download(config.serverUrl, temp, dir)
    },
    (next, version) => replace(home, old, next, version, yes),
  )
}

// 没有用户服务的已接入机器由新版命令停机升级。先核实候选包并准备数据，选版成功后再切换机器根。
// 选版完成而生效前中断时，仍由所选程序在停机核实后继续，不能自动回退或重置队列。
async function manualInstall(home: string) {
  await checkStopped(home, true)
  const release = await acquireLock(home).catch(() => {
    throw new InstallationError(
      'Stop the running program and verify that the installation is idle before a manual upgrade.',
    )
  })
  try {
    const old = await currentRelease(home)
    if ((await readdir(join(home, 'releases'))).length !== 1)
      throw new InstallationError(
        'Cannot identify the previous release. Keep all program and machine directories for inspection.',
      )
    const config = await loadConfig(home)
    const signal = new AbortController().signal
    let finish: (() => Promise<void>) | undefined
    const version = await installRelease(
      home,
      old,
      async (temp, dir) => {
        await mkdir(dir, { mode: 0o700 })
        return download(config.serverUrl, temp, dir)
      },
      async (next, version) => {
        if (version !== pkg.version)
          throw new InstallationError(
            'Use the manual upgrade command from the same release as the center.',
          )
        const candidate = await manualCandidate(home, next, version, signal)
        const prepared = await prepareGeneration(home, config.machineId, signal, candidate)
        await checkStopped(home, true)
        await activate(home, old, next)
        finish = async () => {
          await checkStopped(home, true)
          await candidate.confirm()
          if (!isDeepStrictEqual(config, await loadConfig(home)))
            throw new InstallationError(
              'The machine configuration changed. Keep all machine data and verify the selected release.',
            )
          await activateGeneration(prepared)
        }
      },
    )
    if (!finish) throw new InstallationError('Could not identify the selected release.')
    await finish()
    return version
  } finally {
    await release()
  }
}

export async function upgrade(io: CliIO, yes: boolean, manual = false): Promise<number> {
  const home = homeDir(process.env)
  try {
    if (manual) {
      if (!yes) throw new InstallationError('Confirm the stopped manual upgrade with --yes.')
      const version = await withMaintenance(home, () => manualInstall(home))
      io.stdout(
        'NerveAgents Edge ' + version + ' is installed. Start it with nerveagents-edge run.\n',
      )
      return 0
    }
    const version = await withMaintenance(home, () => install(home, yes))
    await waitForActive(home, version)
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
