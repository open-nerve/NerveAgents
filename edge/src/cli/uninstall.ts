import { rm, unlink, writeFile } from 'node:fs/promises'
import { homeDir } from '../config/config.js'
import { InstallationError, verifyRemoval, withMaintenance } from '../service/installation.js'
import { acquireLock, AlreadyRunningError } from '../service/lock.js'
import { ownedUnit, runSystemctl, UNIT, unitPath, verifyUnit } from '../service/systemd.js'
import type { CliIO } from './main.js'

async function remove(home: string) {
  await verifyRemoval(home)
  const unit = await ownedUnit(home)
  if (unit !== undefined) {
    await verifyUnit()
    await runSystemctl('stop', UNIT)
  }
  const release = await acquireLock(home)
  try {
    if (unit !== undefined) {
      await runSystemctl('disable', UNIT)
      if ((await ownedUnit(home)) !== unit)
        throw new InstallationError('The service file changed. Check it before uninstalling.')
      await unlink(unitPath())
      try {
        await runSystemctl('daemon-reload')
      } catch (error) {
        // 注销没完成，下次仍能认出自己的服务文件。
        await writeFile(unitPath(), unit, { flag: 'wx', mode: 0o600 })
        throw error
      }
    }
    await verifyRemoval(home)
    await rm(home, { recursive: true })
  } finally {
    await release()
  }
}

export async function uninstall(io: CliIO): Promise<number> {
  const home = homeDir(process.env)
  try {
    await withMaintenance(home, () => remove(home))
    io.stdout(
      'NerveAgents Edge was uninstalled. Remove the machine on the web to revoke its registration.\n',
    )
    return 0
  } catch (error) {
    const message =
      error instanceof InstallationError
        ? error.message
        : error instanceof AlreadyRunningError
          ? 'Stop the running edge program before uninstalling.'
          : 'Check the installation directory and user service permissions, then try again.'
    io.stderr('Uninstall incomplete. ' + message + '\n')
    return 2
  }
}
