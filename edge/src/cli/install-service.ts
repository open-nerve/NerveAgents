import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { ConfigError, homeDir, loadConfig } from '../config/config.js'
import {
  currentRelease,
  info,
  InstallationError,
  withMaintenance,
} from '../service/installation.js'
import { isRunning } from '../service/lock.js'
import { waitForActive } from '../service/ready.js'
import { readStatus } from '../service/status.js'
import {
  checkUnitLocation,
  enableLinger,
  ownedUnit,
  prepareUnitDirectory,
  runSystemctl,
  saveUnit,
  serviceUnit,
  UNIT,
  unitPath,
  verifyUnit,
} from '../service/systemd.js'
import type { CliIO } from './main.js'

async function executable(path: string) {
  try {
    await access(path, constants.X_OK)
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function checkedService(home: string) {
  // currentRelease 同时核实安装归属、目录与配置文件的安全性。
  const release = await currentRelease(home)
  const dist = join(home, release, 'dist')
  if (!(await info(dist))?.isDirectory() || !(await info(join(dist, 'cli.js')))?.isFile())
    throw new InstallationError(
      'The installed program is incomplete. Repair the installation first.',
    )
  const { codex } = await loadConfig(home)
  const path = codex.cliPath
  // 不能在 PATH 中另找一个同名程序。安装时确认登录的是配置中的那一份。
  if (!path || !isAbsolute(path) || !(await executable(path)))
    throw new InstallationError(
      'Codex CLI is missing or not executable. Fix agents.codex.cliPath in config.json and retry install-service.',
    )
  return serviceUnit(home, path)
}

const activeState = () => runSystemctl('show', '--property=ActiveState', '--value', UNIT)

// Type=exec 只保证启动了 Node。只等本机状态就绪，中心长期离线也能安装。
async function waitUntilReady(home: string) {
  const deadline = performance.now() + 15000
  do {
    const state = await activeState()
    if (state === 'failed' || state === 'inactive') break
    if (state === 'active') {
      const status = await readStatus(home).catch(() => undefined)
      if (status) return status.version
    }
    await wait(100)
  } while (performance.now() < deadline)
  throw new InstallationError(
    'The user service did not start. Check nerveagents-edge status and logs, then retry install-service.',
  )
}

async function install(home: string) {
  const text = await checkedService(home)
  await prepareUnitDirectory()
  const existing = await ownedUnit(home)
  const loaded = await runSystemctl('show', '--property=FragmentPath', '--value', UNIT)
  if (loaded && (!existing || loaded !== unitPath()))
    throw new InstallationError(
      'A different service is loaded under this name. Check the user service before retrying.',
    )
  const state = loaded ? await activeState() : 'inactive'
  const running = await isRunning(home)
  if (running || (state !== 'inactive' && state !== 'failed')) {
    // 重试可以补全启用和 linger，但绝不自动重启一个可能正在处理回合的程序。
    if (state !== 'active' || !running || existing !== text)
      throw new InstallationError(
        'Another program or service is running. Wait for active turns to finish, stop it and retry install-service.',
      )
  }
  await checkUnitLocation(home, true)
  if (text !== existing) await saveUnit(home, existing, text)
  await runSystemctl('daemon-reload')
  await verifyUnit()
  if ((await ownedUnit(home)) !== text)
    throw new InstallationError('The service file changed. Check it before retrying.')
  await runSystemctl('enable', '--now', UNIT)
  const version = await waitUntilReady(home)
  return { version, linger: await enableLinger() }
}

export async function installService(io: CliIO): Promise<number> {
  const home = homeDir(process.env)
  try {
    const { linger, version } = await withMaintenance(home, () => install(home))
    await waitForActive(home, version)
    io.stdout('NerveAgents Edge is enabled and running as a user service.\n')
    if (!linger)
      io.stderr(
        'The service may stop when you log out. Run loginctl enable-linger or ask an administrator to enable lingering for your account.\n',
      )
    return 0
  } catch (error) {
    const message =
      error instanceof InstallationError
        ? error.message
        : error instanceof ConfigError
          ? error.message + '. Check enrollment and local configuration.'
          : 'Check the installation, disk space and user service permissions, then retry install-service.'
    io.stderr('Service installation incomplete. ' + message + '\n')
    return 2
  }
}
