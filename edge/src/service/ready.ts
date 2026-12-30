import { setTimeout as wait } from 'node:timers/promises'
import { InstallationError } from './installation.js'
import { isRunning } from './lock.js'
import { readStatus } from './status.js'

export async function waitForActive(home: string, version: string) {
  // 放锁前的状态仅表示准备完毕。放锁后不能再按失败自动退回，可能已经有新写入。
  const deadline = performance.now() + 40_000
  for (;;) {
    const active = await readStatus(home).catch(() => undefined)
    if (active && !active.awaitingActivation && active.version === version) return
    if (performance.now() >= deadline || !(await isRunning(home)))
      throw new InstallationError(
        'Cannot confirm the active machine directory. Keep all machine data, check the selected release and service logs before proceeding.',
      )
    await wait(100)
  }
}
