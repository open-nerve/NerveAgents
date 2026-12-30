// 仅使用本机经过实测的原子交换，不支持时不能退到复制或分两步改名。
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { exchangeLocks } from '../service/lock.js'
import { EdgeError } from '../errors.js'

export async function exchange(left: string, right: string, locks: number[]) {
  const child = spawn('/usr/bin/mv', ['-T', '--exchange', '--no-copy', '--', left, right], {
    env: { LC_ALL: 'C' },
    timeout: 10_000,
    stdio: ['ignore', 'ignore', 'ignore', ...locks],
  })
  const [code] = await once(child, 'close')
  if (code !== 0)
    throw new EdgeError(
      'storage_error',
      'Directory exchange was not confirmed. Keep both machine directories and restart to check the saved operation.',
    )
}

export async function probeExchange(parent: string) {
  const dir = await mkdtemp(join(parent, '.probe-'))
  const a = join(dir, 'left')
  const b = join(dir, 'right')
  try {
    await mkdir(a, { mode: 0o700 })
    await mkdir(b, { mode: 0o700 })
    const id = async (path: string) => (await stat(path, { bigint: true })).ino
    const left = await id(a)
    const right = await id(b)
    await exchange(a, b, exchangeLocks(dirname(parent), true))
    if ((await id(a)) !== right || (await id(b)) !== left) throw Error()
  } catch {
    throw new EdgeError(
      'storage_error',
      'Atomic directory exchange failed. Keep the old data intact and check the file system and /usr/bin/mv --exchange --no-copy support.',
    )
  } finally {
    for (const path of [a, b, dir]) await rmdir(path).catch(() => {})
  }
}
