// 程序目录和用户的凭证、配置、暂存分开。只有 current 这条相对链接参与升级。
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { syncDir } from '../store/files.js'
import { acquireLock, AlreadyRunningError, isRunning } from './lock.js'

export class InstallationError extends Error {}

const MARKER = '.nerveagents-install'
const RELEASE_MARKER = '.nerveagents-release'
const BIN = '../current/dist/cli.js'
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
export const VERSION = /^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}$/
const unsafe = () =>
  new InstallationError(
    'This is not a private NerveAgents installation. Check the installation directory and its owner.',
  )
const executable = promisify(execFile)

export async function withMaintenance<T>(home: string, task: () => Promise<T>): Promise<T> {
  let release
  try {
    release = await acquireLock(home, 'manage')
  } catch (error) {
    throw new InstallationError(
      error instanceof AlreadyRunningError ? error.message : 'Cannot lock this installation.',
    )
  }
  try {
    return await task()
  } finally {
    await release()
  }
}

export const info = (path: string) =>
  lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return undefined
    throw e
  })

function identity(home: string) {
  return createHash('sha256').update(home).digest('hex')
}

async function checkPath(home: string) {
  const parent = dirname(home)
  const user = resolve(homedir())
  if (
    home !== resolve(home) ||
    home === parent ||
    user === home ||
    user.startsWith(home + '/') ||
    (await realpath(parent)) !== parent
  )
    throw unsafe()
}

export async function installationId(home: string) {
  await checkPath(home)
  const dir = await info(home)
  const marker = join(home, MARKER)
  const file = await info(marker)
  if (
    !dir?.isDirectory() ||
    dir.uid !== process.getuid!() ||
    dir.mode & 0o077 ||
    !file?.isFile() ||
    file.uid !== dir.uid ||
    file.nlink !== 1 ||
    file.size > 160
  )
    throw unsafe()
  const [id, hash] = (await readFile(marker, 'utf8')).trim().split(' ')
  if (!id || !UUID.test(id) || hash !== identity(home)) throw unsafe()
  return id
}

export async function verifyHome(home: string): Promise<void> {
  await installationId(home)
  // loadConfig 会主动修正凭证权限，所以连读取前也要拒绝链接。
  for (const name of ['config.json', 'credential']) {
    const file = await info(join(home, name))
    if (!file) continue
    if (!file.isFile() || file.uid !== process.getuid!()) throw unsafe()
    if (file.nlink === 1) continue
    // 接入中断后，.enroll 里可能还有同一文件的临时硬链接。
    const stage = join(home, '.enroll')
    await ownDir(stage)
    const staged = await info(join(stage, name))
    if (file.nlink !== 2 || staged?.dev !== file.dev || staged.ino !== file.ino) throw unsafe()
  }
}

async function prepare(home: string) {
  await checkPath(home)
  const existing = await info(home)
  if (existing) {
    if (!existing.isDirectory() || existing.uid !== process.getuid!()) throw unsafe()
    if ((await readdir(home)).length > 0) {
      await verifyHome(home)
      if ((await info(join(home, 'config.json'))) || (await info(join(home, 'credential'))))
        throw new InstallationError(
          'This installation already has registration data. Do not enroll it again.',
        )
      return
    }
  }
  // 安装前中断，不留下只有一半内容的归属标记。rename 也不能覆盖非空目录。
  const stage = await mkdtemp(join(dirname(home), '.nerveagents-new-'))
  try {
    await writeFile(join(stage, MARKER), randomUUID() + ' ' + identity(home) + '\n', {
      mode: 0o600,
    })
    await rename(stage, home)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function ownDir(path: string, create = false) {
  if (create) await mkdir(path, { mode: 0o700, recursive: true })
  const stats = await info(path)
  if (!stats?.isDirectory() || stats.uid !== process.getuid!() || stats.mode & 0o022) throw unsafe()
}

export async function currentRelease(home: string): Promise<string> {
  await verifyHome(home)
  await ownDir(join(home, 'releases'))
  const link = await info(join(home, 'current'))
  if (!link?.isSymbolicLink() || link.nlink !== 1 || link.uid !== process.getuid!()) throw unsafe()
  const target = await readlink(join(home, 'current'))
  if (!target.startsWith('releases/') || !UUID.test(target.slice('releases/'.length)))
    throw unsafe()
  await verifyRelease(home, target)
  return target
}

async function verifyRelease(home: string, target: string) {
  const dir = join(home, target)
  await ownDir(dir)
  const marker = join(dir, RELEASE_MARKER)
  await regularFile(marker)
  if ((await readFile(marker, 'utf8')) !== (await releaseMarker(home, target))) throw unsafe()
}

// 卸载还会删除 current 以外的版本。中断安装可以没有 current，不能替外来目录认领归属。
export async function verifyRemoval(home: string) {
  await verifyHome(home)
  if (await info(join(home, 'current'))) await currentRelease(home)
  const dir = join(home, 'releases')
  if (!(await info(dir))) return
  await ownDir(dir)
  for (const name of await readdir(dir)) {
    if (!UUID.test(name)) throw unsafe()
    await verifyRelease(home, 'releases/' + name)
  }
}

async function releaseMarker(home: string, target: string) {
  return (await installationId(home)) + ' ' + target + '\n'
}

async function selected(home: string) {
  return (await info(join(home, 'current'))) ? currentRelease(home) : undefined
}

// 复制、下载、检验和递归清理都可能中断。只把带完整归属标记的目录移入 releases，
// 旧版本也先移出再清理，否则一个残留目录就能让以后的卸载一直失败。
export async function installRelease(
  home: string,
  old: string | undefined,
  stage: (temp: string, dir: string) => Promise<string | void>,
  select: (next: string, version: string) => Promise<void>,
) {
  const temp = await mkdtemp(join(home, '.install-'))
  const dir = join(temp, 'program')
  const releases = join(home, 'releases')
  const next = 'releases/' + randomUUID()
  const retire = async (target: string) => {
    await verifyRelease(home, target)
    await rename(join(home, target), dir)
    await syncDir(releases)
  }
  try {
    const expected = await stage(temp, dir)
    const version = await checkRelease(dir, expected ?? undefined)
    await chmod(dir, 0o700)
    await writeFile(join(dir, RELEASE_MARKER), await releaseMarker(home, next), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    await syncDir(dir)
    await ownDir(releases)
    if ((await selected(home)) !== old || (await info(join(home, next)))) throw unsafe()
    await rename(dir, join(home, next))
    await syncDir(releases)
    try {
      await select(next, version)
    } catch (error) {
      // 回退未确认时保留两个版本，不能删除 current 仍可能指向的程序。
      if ((await selected(home)) === old) await retire(next)
      throw error
    }
    if ((await currentRelease(home)) !== next) throw unsafe()
    if (old) await retire(old)
    return version
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

export async function activate(home: string, expected: string | undefined, target: string) {
  await ownDir(join(home, 'releases'))
  await verifyRelease(home, target)
  const swap = join(home, '.current-' + randomUUID())
  try {
    await symlink(target, swap)
    // 停机和回退都可能等待很久，替换链接前要再确认仍然是原来的版本。
    if ((await selected(home)) !== expected) throw unsafe()
    await rename(swap, join(home, 'current'))
    await syncDir(home)
  } finally {
    await rm(swap, { force: true })
  }
}

async function regularFile(path: string) {
  const file = await info(path)
  if (!file?.isFile() || file.nlink !== 1 || file.size === 0)
    throw new InstallationError('The package is missing a regular program file. Download it again.')
}

async function checkRelease(dir: string, expected?: string) {
  const entry = join(dir, 'dist', 'cli.js')
  const release = join(dir, 'RELEASE')
  const manifest = join(dir, 'package.json')
  for (const name of ['dist', 'node_modules']) {
    const path = join(dir, name)
    if (!(await info(path))?.isDirectory()) throw unsafe()
    await chmod(path, 0o700)
  }
  for (const path of [
    release,
    manifest,
    entry,
    join(dir, 'dist', 'checkdir-child.js'),
    join(dir, 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js'),
  ])
    await regularFile(path)
  const version = (await readFile(release, 'utf8')).trim()
  const pkg: unknown = JSON.parse(await readFile(manifest, 'utf8'))
  if (
    !VERSION.test(version) ||
    (expected !== undefined && version !== expected) ||
    !pkg ||
    typeof pkg !== 'object' ||
    !('version' in pkg) ||
    pkg.version !== version
  )
    throw new InstallationError(
      'The package version does not match the download. Check the center and try again.',
    )
  await chmod(entry, 0o700)
  // 实际启动一次，不能只校验两个版本文件。
  const { stdout } = await executable(process.execPath, [entry, '--version'], {
    cwd: dir,
    timeout: 15000,
    maxBuffer: 8192,
  })
  const match = /^([0-9.]+) \(protocol [0-9]+\)$/.exec(stdout.trim())
  if (match?.[1] !== version)
    throw new InstallationError('The executable and the release have different versions.')
  return version
}

export async function installInitial(home: string, source: string): Promise<void> {
  try {
    await prepare(home)
    await ownDir(join(home, 'releases'), true)
    await ownDir(join(home, 'bin'), true)
    const bin = join(home, 'bin', 'nerveagents-edge')
    const command = await info(bin)
    if (command && (!command.isSymbolicLink() || (await readlink(bin)) !== BIN)) throw unsafe()
    const old = await selected(home)
    await installRelease(
      home,
      old,
      async (_, dest) => {
        await cp(source, dest, {
          recursive: true,
          force: false,
          errorOnExist: true,
          filter: async (path) => {
            if (path === join(source, RELEASE_MARKER)) return false
            const file = await lstat(path)
            if (!file.isDirectory() && !(file.isFile() && file.nlink === 1)) throw unsafe()
            return true
          },
        })
      },
      async (next) => {
        if (!command) await symlink(BIN, bin)
        await activate(home, old, next)
      },
    )
  } catch (error) {
    if (error instanceof InstallationError) throw error
    throw new InstallationError(
      'Could not install the package. Check the download, disk space and directory permissions, then try again.',
    )
  }
}

const uncertain = () =>
  new InstallationError(
    'Cannot confirm the running release. Keep both programs and machine directories, check current, releases and the package against the original download, and retry the upgrade.',
  )

// 摘要来自经下载校验的包，运行中的文件、安装标记和目录身份在两次检查之间也不能被替换。
async function programIdentity(
  home: string,
  target: string,
  version: string,
  signal: AbortSignal,
  sync: boolean,
) {
  const dir = join(home, target)
  const fingerprint = createHash('sha256')
  const files = new Map<string, string>()
  async function walk(name: string) {
    signal.throwIfAborted()
    const path = join(dir, name)
    const file = await lstat(path, { bigint: true })
    if (file.uid !== BigInt(process.getuid!()) || file.mode & 0o022n) throw unsafe()
    fingerprint.update([name, file.dev, file.ino, file.mode].join(':'))
    if (file.isDirectory()) {
      for (const child of (await readdir(path)).sort()) await walk(join(name, child))
      if (sync) await syncDir(path)
    } else {
      if (!file.isFile() || file.nlink !== 1n || !file.size || file.size > 256n * 1024n * 1024n)
        throw unsafe()
      const handle = await open(path, 'r')
      try {
        const data = await handle.readFile({ signal })
        const hash = createHash('sha256').update(data).digest('hex')
        files.set(name, hash)
        fingerprint.update(hash)
        if (sync) await handle.sync()
      } finally {
        await handle.close()
      }
    }
  }
  await walk('')
  const list: unknown = JSON.parse(await readFile(join(dir, 'FILES.sha256'), 'utf8'))
  files.delete(RELEASE_MARKER)
  files.delete('FILES.sha256')
  if (
    !list ||
    typeof list !== 'object' ||
    Object.keys(list).length !== files.size ||
    !Object.entries(list).every(
      ([key, value]) => typeof value === 'string' && files.get(key) === value,
    )
  )
    throw uncertain()
  if (
    (await readFile(join(dir, 'RELEASE'), 'utf8')).trim() !== version ||
    (JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { version?: string })
      .version !== version
  )
    throw uncertain()
  return fingerprint.digest('hex')
}

// 手动升级和托管升级都要在旧程序移走后重新校验并同步所选目录。
async function confirmSelected(
  home: string,
  selected: string,
  version: string,
  signal: AbortSignal,
  fingerprint: string,
) {
  const releases = join(home, 'releases')
  if ((await currentRelease(home)) !== selected || (await readdir(releases)).length !== 1)
    throw uncertain()
  if ((await programIdentity(home, selected, version, signal, true)) !== fingerprint)
    throw uncertain()
  await syncDir(releases)
  await syncDir(home)
  if ((await currentRelease(home)) !== selected || (await readdir(releases)).length !== 1)
    throw uncertain()
}

export async function manualCandidate(
  home: string,
  target: string,
  version: string,
  signal: AbortSignal,
) {
  await verifyRelease(home, target)
  const fingerprint = await programIdentity(home, target, version, signal, true)
  return {
    fingerprint,
    mode: 'manual' as const,
    confirm: () => confirmSelected(home, target, version, signal, fingerprint),
  }
}

/** 由 run 记录实际入口。非托管安装不得有残缺的安装标记，也不能直接运行另一个版本。 */
export async function observeProgram(
  home: string,
  entry: string,
  version: string,
  signal: AbortSignal,
  confirmed = false,
) {
  const releases = join(home, 'releases')
  const managed = async () =>
    !!(
      (await info(join(home, MARKER))) ||
      (await info(join(home, 'current'))) ||
      (await info(releases)) ||
      entry.startsWith(releases + '/')
    )
  if (!(await managed())) {
    if (confirmed) throw uncertain()
    return {
      fingerprint: null,
      mode: 'unmanaged' as const,
      async confirm() {
        if (await managed()) throw uncertain()
      },
    }
  }
  const selected = await currentRelease(home)
  if (entry !== join(home, selected, 'dist', 'cli.js')) throw uncertain()
  const fingerprint = await programIdentity(home, selected, version, signal, false)
  const others = (await readdir(releases))
    .map((name) => 'releases/' + name)
    .filter((name) => name !== selected)
  const previous = others[0]
  if (others.length > 1 || (confirmed && previous)) throw uncertain()
  if (previous) {
    if (!UUID.test(previous.slice('releases/'.length))) throw unsafe()
    if (!(await isRunning(home, 'manage'))) throw uncertain()
    await verifyRelease(home, previous)
    for (const path of [
      'RELEASE',
      'package.json',
      'dist/cli.js',
      'dist/checkdir-child.js',
      'node_modules/@agentclientprotocol/codex-acp/dist/index.js',
    ])
      await regularFile(join(home, previous, path))
  }
  return {
    fingerprint,
    mode: previous
      ? ('upgrade' as const)
      : confirmed
        ? ('confirmed' as const)
        : ('install' as const),
    async confirm(replied: boolean) {
      // 0.1.0 的升级命令没有确认应答。只有它收到就绪后移走了已辨认的原程序，才能继续。
      if (previous && (!replied || (await info(join(home, previous))))) throw uncertain()
      await confirmSelected(home, selected, version, signal, fingerprint)
    },
  }
}
