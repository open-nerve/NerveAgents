// 只管理当前用户自己的单元。名字相同不代表是本次安装创建的服务。
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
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

/** 安装时也能用，不能覆盖同名的其他服务。 */
export async function ownedUnit(home: string): Promise<string | undefined> {
  const path = unitPath()
  const file = await info(path)
  if (!file) return undefined
  if (file.isFile() && file.uid === process.getuid!() && file.nlink === 1 && file.size < 65536) {
    const text = await readFile(path, 'utf8')
    if (text.startsWith(await unitMarker(home))) return text
  }
  throw new InstallationError(
    'The service file belongs to a different installation. Check the user service before continuing.',
  )
}

/** systemd 可能加载的是另一个路径的同名单元。 */
export async function verifyUnit(): Promise<void> {
  const loaded = await runSystemctl('show', '--property=FragmentPath', '--value', UNIT)
  if (loaded !== unitPath())
    throw new InstallationError(
      'The user service was loaded from a different location. Check the unit and reload systemd.',
    )
}
