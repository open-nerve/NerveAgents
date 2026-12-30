// 只管理当前用户自己的单元。名字相同不代表是本次安装创建的服务。
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { syncDir, writeWhole } from '../store/files.js'
import { info, installationId, InstallationError } from './installation.js'

export const UNIT = 'nerveagents-edge.service'
const run = promisify(execFile)

export function unitPath(): string {
  const config = process.env.XDG_CONFIG_HOME
  return join(
    config && isAbsolute(config) ? config : join(homedir(), '.config'),
    'systemd',
    'user',
    UNIT,
  )
}

export async function unitMarker(home: string): Promise<string> {
  return '# Managed by NerveAgents ' + (await installationId(home)) + '\n'
}

export async function runSystemctl(...args: string[]): Promise<string> {
  try {
    const { stdout } = await run('systemctl', ['--user', ...args], {
      timeout: 60000,
      maxBuffer: 65536,
    })
    return stdout.trim()
  } catch {
    throw new InstallationError(
      'The user service could not complete ' +
        args[0] +
        '. Check systemctl --user status nerveagents-edge.service and retry.',
    )
  }
}

const stagePrefix = async (home: string) => '.nerveagents-' + (await installationId(home)) + '-'

// 只有 link 成功、清理尚未完成时才有两个名字。保留随机后缀，避免在上次留下的
// 目录里写文件，或让 link 之前的中断妨碍重试。正常启动不会遍历单元目录。
async function interruptedStage(home: string, file: Stats) {
  const dir = dirname(unitPath())
  const prefix = await stagePrefix(home)
  for (const name of await readdir(dir)) {
    if (!name.startsWith(prefix) || !/^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length))) continue
    const path = join(dir, name)
    const stage = await info(path)
    if (!stage?.isDirectory() || stage.uid !== file.uid || stage.mode & 0o077) continue
    const copy = await info(join(path, UNIT))
    if (copy?.isFile() && copy.dev === file.dev && copy.ino === file.ino) return path
  }
}

// 不记录路径本身。换了 XDG_CONFIG_HOME 的终端也不能把找不到旧服务当成未注册。
export async function checkUnitLocation(home: string, remember = false) {
  const marker = join(home, '.service-location')
  const identity = createHash('sha256').update(unitPath()).digest('hex') + '\n'
  const file = await info(marker)
  if (file) {
    if (
      !file.isFile() ||
      file.uid !== process.getuid!() ||
      file.nlink !== 1 ||
      file.size !== identity.length ||
      (await readFile(marker, 'utf8')) !== identity
    )
      throw new InstallationError(
        'Check the service location and use the original XDG_CONFIG_HOME before continuing.',
      )
  } else if (remember) {
    const stage = join(home, '.location-' + randomUUID())
    try {
      await writeWhole(stage, identity)
      await rename(stage, marker)
      await syncDir(home)
    } catch (error) {
      await rm(stage, { force: true })
      throw error
    }
  }
}

/** 安装、升级、卸载都持有管理锁。不能覆盖同名的其他服务。 */
export async function ownedUnit(home: string): Promise<string | undefined> {
  await checkUnitLocation(home)
  const path = unitPath()
  const file = await info(path)
  if (!file) return undefined
  const foreign = new InstallationError(
    'The service file belongs to a different installation. Check the user service before continuing.',
  )
  if (!file.isFile() || file.uid !== process.getuid!() || file.size >= 65536) throw foreign
  const stage = file.nlink === 2 ? await interruptedStage(home, file) : undefined
  if (file.nlink !== 1 && !stage) throw foreign
  const text = await readFile(path, 'utf8')
  if (!text.startsWith(await unitMarker(home))) throw foreign
  if (stage) {
    await unlink(join(stage, UNIT))
    await rmdir(stage).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOTEMPTY') throw error
    })
    await syncDir(dirname(path))
  }
  return text
}

/** systemd 可能加载的是另一个路径的同名单元。 */
export async function verifyUnit(): Promise<void> {
  const loaded = await runSystemctl('show', '--property=FragmentPath', '--value', UNIT)
  if (loaded !== unitPath())
    throw new InstallationError(
      'The user service was loaded from a different location. Check the unit and reload systemd.',
    )
  // systemd 也按短横线前缀加载覆盖文件。保留系统通用的 service.d 策略。
  const overrides = await runSystemctl('show', '--property=DropInPaths', '--value', UNIT)
  if (overrides.includes(UNIT + '.d/') || overrides.includes('nerveagents-.service.d/'))
    throw new InstallationError('Check the existing user service override files before retrying.')
}

// systemd 的说明符即使在双引号中也会展开。ExecStart 还需用 : 禁用变量替换。
// Environment 不做变量替换，$ 保持原样。服务文件里不复制整个终端环境。
function quote(value: string): string {
  if (/\p{Cc}/u.test(value)) throw invalidPath()
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"'
}

const invalidPath = () =>
  new InstallationError(
    'Use absolute paths without control characters for the service environment.',
  )

export async function serviceUnit(home: string, cliPath: string): Promise<string> {
  const node = dirname(process.execPath)
  const cli = dirname(cliPath)
  // systemd 即使读懂了转义，也拒绝可执行文件本身的路径带引号或反斜杠。
  if (/['"\\]/u.test(process.execPath) || node.includes(delimiter))
    throw new InstallationError(
      'Use Node.js in a directory without quotes, backslashes or colons and retry install-service.',
    )
  if (cli.includes(delimiter))
    throw new InstallationError('Use a Codex CLI directory without colons and update config.json.')
  const dirs = new Set([node, cli, '/usr/local/bin', '/usr/bin', '/bin'])
  const environment = [
    'HOME=' + homedir(),
    'NERVEAGENTS_HOME=' + home,
    'PATH=' + Array.from(dirs).join(delimiter),
  ]
  for (const name of ['CODEX_HOME', 'NODE_EXTRA_CA_CERTS']) {
    const value = process.env[name]
    if (!value) continue
    if (!isAbsolute(value) || Buffer.byteLength(value) >= 4096) throw invalidPath()
    environment.push(name + '=' + value)
  }
  const entry = join(home, 'current', 'dist', 'cli.js')
  return (
    (await unitMarker(home)) +
    [
      '[Unit]',
      'Description=NerveAgents Edge',
      '',
      '[Service]',
      'Type=exec',
      ...environment.map((s) => 'Environment=' + quote(s)),
      'ExecStart=' + quote(':' + process.execPath) + ' ' + quote(entry) + ' run',
      'Restart=on-failure',
      'RestartSec=5s',
      'RestartPreventExitStatus=2',
      'KillMode=mixed',
      'TimeoutStopSec=40s',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n')
  )
}

// 安装前先检查可写目录。不能经过链接在另一处创建文件。
export async function prepareUnitDirectory(): Promise<void> {
  const dir = dirname(unitPath())
  if (!isAbsolute(homedir()) || /\p{Cc}/u.test(dir)) throw invalidPath()
  const config = dirname(dirname(dir))
  let existing = config
  while (!(await info(existing))) existing = dirname(existing)
  const unsafe = () =>
    new InstallationError(
      'Check the user service directory, its owner, permissions and symbolic links.',
    )
  if ((await realpath(existing)) !== existing) throw unsafe()
  for (const path of [config, dirname(dir), dir]) {
    await mkdir(path, { recursive: true, mode: 0o700 })
    const file = await info(path)
    if (!file?.isDirectory() || file.uid !== process.getuid!() || file.mode & 0o022) throw unsafe()
  }
}

/** 首次创建时原子地拒绝覆盖，更新时再次核实归属。暂存文件也不借用现有名字。 */
export async function saveUnit(home: string, previous: string | undefined, text: string) {
  const path = unitPath()
  const dir = dirname(path)
  const stage = await mkdtemp(join(dir, await stagePrefix(home)))
  const next = join(stage, UNIT)
  try {
    await writeWhole(next, text)
    if (previous === undefined) await link(next, path)
    else {
      if ((await ownedUnit(home)) !== previous)
        throw new InstallationError('The service file changed. Check it before retrying.')
      await rename(next, path)
    }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
  await syncDir(dir)
}

export async function enableLinger(): Promise<boolean> {
  const uid = String(process.getuid!())
  const options = { timeout: 10000, maxBuffer: 65536 }
  // 拒绝授权、logind 不存在等情况都不能让安装脚本卡在交互提示上。
  await run('loginctl', ['enable-linger', '--no-ask-password', uid], options).catch(() => {})
  try {
    const { stdout } = await run(
      'loginctl',
      ['show-user', '--property=Linger', '--value', uid],
      options,
    )
    return stdout.trim() === 'yes'
  } catch {
    return false
  }
}

// 仅停机核查才可人工确认切换。手动升级只接受从未注册用户服务的安装，不能绕过托管流程。
export async function checkStopped(home: string, manual = false) {
  if (!(await info(join(home, '.service-location'))) && !(await info(unitPath()))) return
  if (manual || !(await ownedUnit(home)))
    throw new InstallationError(
      'A user service is registered or its location cannot be verified. Check the service and use the managed upgrade command.',
    )
  await verifyUnit()
  const state = await runSystemctl('show', '--property=ActiveState', '--value', UNIT)
  if (state !== 'inactive' && state !== 'failed')
    throw new InstallationError('Stop the user service before confirming the selected release.')
}
