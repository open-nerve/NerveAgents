// 运行锁覆盖准备、切换和正常运行。旧安装器拿着维护锁等就绪，只有切换步骤能同时持有两把锁。
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EdgeError } from '../errors.js'
import { exchangeLocks, holdsLock } from '../service/lock.js'
import { exchange, probeExchange } from './exchange.js'
import { checkId, guard, syncDir, writeWhole } from './files.js'
import {
  directoryId,
  inspectActive,
  inspectCopy,
  inspectLegacy,
  privateFile,
  requireSafe,
  stores,
} from './legacy.js'

interface Manifest {
  machineId: string
  generation: string
  original: string | null
  candidate: string
  source: string
  copy: string
  directories: string[]
  waitingRecords: number
  program: string | null
}

type Phase = 'exchange' | 'active'

interface Prepared {
  home: string
  parent: string
  root: string
  sibling: string
  record: string
  signal: AbortSignal
  manifest: Manifest
  phase: Phase | undefined
  waitingRecords: number
}

export interface ActiveGeneration {
  machineId: string
  directory: string
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const encode = (manifest: Manifest, phase: Phase) => {
  const content = { ...manifest, phase }
  return JSON.stringify({ ...content, checksum: digest(JSON.stringify(content)) })
}

async function exists(path: string) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function readRecord(record: string, machineId: string, signal: AbortSignal) {
  if (!(await exists(record))) return
  const text = (await privateFile(record, signal, 4096)).data.toString()
  const { phase, checksum, ...manifest } = JSON.parse(text) as Manifest & {
    phase: Phase
    checksum: string
  }
  requireSafe(
    (phase === 'exchange' || phase === 'active') &&
      manifest.machineId === machineId &&
      typeof manifest.generation === 'string' &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(manifest.generation) &&
      typeof checksum === 'string' &&
      encode(manifest, phase) === text,
  )
  return { manifest, phase }
}

async function directoryIds(directory: string) {
  const ids = [await directoryId(directory)]
  for (const name of stores) ids.push(await directoryId(join(directory, name)))
  return ids
}

async function verifyCandidate(
  path: string,
  manifest: Manifest,
  signal: AbortSignal,
  active = false,
) {
  requireSafe((await directoryId(path)) === manifest.candidate)
  const blocker = await privateFile(join(path, 'spool'), signal, 0)
  requireSafe(!blocker.data.length)
  const marker = await privateFile(join(path, '.complete'), signal, 4096)
  requireSafe(marker.data.toString() === JSON.stringify(manifest))
  const directory = join(path, 'v2')
  requireSafe(
    JSON.stringify(await directoryIds(directory)) === JSON.stringify(manifest.directories),
  )
  if (!active) requireSafe((await inspectCopy(directory, signal)) === manifest.copy)
}

async function verifyPair({ root, sibling, manifest, signal }: Prepared) {
  // 交换返回错误或进程先退出时，不能凭记录推断交换是否完成。用实际方向核对内容。
  const current = (await exists(root)) ? await directoryId(root) : null
  const other = (await exists(sibling)) ? await directoryId(sibling) : null
  const swapped = current === manifest.candidate
  requireSafe(
    swapped
      ? other === manifest.original
      : current === manifest.original && other === manifest.candidate,
  )
  if (manifest.original !== null) {
    const found = await inspectLegacy(swapped ? sibling : root, signal)
    requireSafe(
      found.source === manifest.source &&
        found.copy === manifest.copy &&
        found.waitingRecords === manifest.waitingRecords,
    )
  }
  await verifyCandidate(swapped ? root : sibling, manifest, signal)
  return swapped
}

// 外置记录丢失时，不能把别人换回来的旧根当成从未升级。允许保留未交换的准备目录，
// 其中只能有候选根的内容。旧机器根的 spool 是目录，任何时候都不能当成准备残留。
async function checkRetained(
  parent: string,
  prefix: string,
  hasOriginal: boolean,
  signal: AbortSignal,
) {
  for (const name of await readdir(parent)) {
    if (!name.startsWith(prefix) || name.length !== prefix.length + 36) continue
    requireSafe(hasOriginal)
    const path = join(parent, name)
    await directoryId(path)
    for (const file of await readdir(path)) {
      if (file === 'spool') await privateFile(join(path, file), signal, 0)
      else if (file === 'v2') await directoryId(join(path, file))
      else requireSafe(file === '.complete' || file === '.complete.tmp')
    }
  }
}

// 新安装无需交换能力。已生效目录中记录和待发内容会继续变化，不能再按旧副本重建。
export async function prepareGeneration(
  home: string,
  machineId: string,
  signal: AbortSignal,
  selection?: {
    fingerprint: string | null
    mode: 'unmanaged' | 'install' | 'upgrade' | 'confirmed' | 'manual'
  },
): Promise<Prepared> {
  return guard('machine generation', async () => {
    signal.throwIfAborted()
    requireSafe(holdsLock(home, 'run'))
    checkId(machineId)
    const parent = join(home, 'machines')
    const root = join(parent, machineId)
    const record = join(parent, '.generation-' + machineId + '.json')
    const paths = { home, root, parent, record, signal }
    await mkdir(home, { recursive: true, mode: 0o700 })
    const owner = await lstat(home)
    requireSafe(owner.uid === process.getuid!() && owner.isDirectory() && !(owner.mode & 0o022))
    const confirmed = selection?.mode === 'confirmed'
    const manual = selection?.mode === 'manual'
    const upgrading = confirmed || manual || selection?.mode === 'upgrade'
    if (confirmed || manual) requireSafe(holdsLock(home, 'manage') && selection.fingerprint)
    if (!(await exists(parent))) {
      requireSafe(!upgrading)
      await mkdir(parent, { mode: 0o700 })
      await syncDir(home)
    }
    await directoryId(parent)
    const saved = await readRecord(record, machineId, signal)
    const program = selection?.fingerprint ?? null
    const generation = saved?.manifest.generation ?? randomUUID()
    const retained = '.retained-' + machineId + '-'
    const initial = '.initial-' + machineId + '-'
    const original = saved
      ? saved.manifest.original
      : (await exists(root))
        ? await directoryId(root)
        : null
    const sibling = join(parent, (original === null ? initial : retained) + generation)
    // 明确停机确认只补上未取得安装器应答的步骤，不能替代已有的切换或生效记录。
    if (confirmed) requireSafe(!saved)
    // 后续停机升级只校验活动目录，不重复转换，也不能替换尚待完成的升级。
    if (manual && saved) requireSafe(saved.phase === 'active')
    if (saved) {
      const { manifest, phase } = saved
      const prepared = {
        ...paths,
        sibling,
        manifest,
        phase,
        waitingRecords: manifest.waitingRecords,
      }
      if (phase === 'active') {
        await verifyCandidate(root, manifest, signal, true)
        prepared.waitingRecords = await inspectActive(join(root, 'v2'), signal)
      } else {
        requireSafe(manifest.program === program)
        if (!(await verifyPair(prepared)) && manifest.original !== null) await probeExchange(parent)
      }
      return prepared
    }
    await checkRetained(parent, retained, original !== null, signal)
    if (original !== null) {
      if (selection?.mode === 'install')
        throw new EdgeError(
          'storage_error',
          'A previous machine directory exists without a confirmed upgrade. Keep all data. If the previous program was retired, stop the service, verify the selected release and original directory, then use nerveagents-edge run --confirm-upgrade.',
        )
      requireSafe(JSON.stringify((await readdir(root)).sort()) === JSON.stringify(stores))
      await probeExchange(parent)
    } else requireSafe(!upgrading)
    // 一个未生效的准备副本可能已过期。总是另建，绝不能把交换后的旧根交给临时目录清理。
    await mkdir(sibling, { mode: 0o700 })
    const directory = join(sibling, 'v2')
    await mkdir(directory, { mode: 0o700 })
    const source = await inspectLegacy(original === null ? undefined : root, signal, directory)
    const manifest = {
      machineId,
      generation,
      original,
      candidate: await directoryId(sibling),
      ...source,
      directories: await directoryIds(directory),
      program,
    }
    await writeFile(join(sibling, 'spool'), '', { mode: 0o600, flag: 'wx', flush: true, signal })
    await writeWhole(join(sibling, '.complete'), JSON.stringify(manifest))
    await syncDir(parent)
    const prepared: Prepared = {
      ...paths,
      sibling,
      manifest,
      phase: undefined,
      waitingRecords: manifest.waitingRecords,
    }
    requireSafe(!(await verifyPair(prepared)))
    return prepared
  })
}

async function persist({ record, manifest }: Prepared, phase: Phase) {
  await writeWhole(record, encode(manifest, phase), true)
}

export async function activateGeneration(prepared: Prepared): Promise<ActiveGeneration> {
  return guard('machine generation', async () => {
    const { home, signal, record, parent, root, sibling, phase, manifest } = prepared
    const { machineId } = manifest
    requireSafe(holdsLock(home, 'run') && holdsLock(home, 'manage'))
    signal.throwIfAborted()
    const saved = await readRecord(record, machineId, signal)
    requireSafe(
      saved?.phase === phase &&
        (!saved || JSON.stringify(saved.manifest) === JSON.stringify(manifest)),
    )
    if (phase === 'active') {
      await verifyCandidate(root, manifest, signal, true)
      requireSafe((await inspectActive(join(root, 'v2'), signal)) === prepared.waitingRecords)
      // 生效记录改名后若同步报错，上次进程不会开始恢复；这一次先把它同步好。
      await syncDir(parent)
    } else {
      const swapped = await verifyPair(prepared)
      signal.throwIfAborted()
      if (!phase) {
        requireSafe(!swapped)
        await persist(prepared, 'exchange')
      } else if (!swapped) {
        // 上次可能刚改完外置记录的名字就退出，未必来得及同步目录。
        await syncDir(parent)
      }
      signal.throwIfAborted()
      if (!swapped) {
        if (manifest.original === null) await rename(sibling, root)
        else await exchange(root, sibling, exchangeLocks(home))
      }
      await syncDir(parent)
      requireSafe(await verifyPair(prepared))
      await persist(prepared, 'active')
    }
    return { machineId, directory: join(root, 'v2') }
  })
}
