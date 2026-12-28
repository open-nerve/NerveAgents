// 存储测试共用：临时目录、制造读写故障
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, vi } from 'vitest'

const roots: string[] = []

/** 返回一个还不存在的目录，让被测代码自己建 */
export async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nerveagents-store-'))
  roots.push(root)
  return join(root, 'store')
}

export async function cleanup(): Promise<void> {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
}

/** 把目录换成同名文件，里面的读写全部失败（测试以 root 运行时权限拦不住）。返回恢复的办法 */
export async function breakDir(dir: string): Promise<() => Promise<void>> {
  await rename(dir, `${dir}.moved`)
  await writeFile(dir, '')
  return async () => {
    await rm(dir)
    await rename(`${dir}.moved`, dir)
  }
}

/** 所有打开的文件共用的原型，改它上面的方法就能让读写出错 */
export async function fileHandlePrototype(): Promise<FileHandle> {
  const handle = await open(tmpdir())
  await handle.close()
  return Object.getPrototypeOf(handle) as FileHandle
}

/** 一个手动完成的 Promise */
export function gate() {
  let open = () => {}
  const opened = new Promise<void>((done) => (open = done))
  return { open, opened }
}

export const ioError = (code: string) => Object.assign(new Error(code), { code })

/** 下一次写只写进去一半就报磁盘满 */
export async function fillDiskMidWrite(): Promise<void> {
  const prototype = await fileHandlePrototype()
  const write = prototype.write as (...args: unknown[]) => Promise<unknown>
  vi.spyOn(prototype, 'write').mockImplementationOnce(async function (this: FileHandle, ...args) {
    const [buffer, offset, length, position] = args as unknown as [Buffer, number, number, number]
    await write.call(this, buffer, offset, Math.floor(length / 2), position)
    throw ioError('ENOSPC')
  })
}

export async function modes(dir: string): Promise<Record<string, number>> {
  const found: Record<string, number> = { '.': (await stat(dir)).mode & 0o777 }
  for (const name of await readdir(dir)) found[name] = (await stat(join(dir, name))).mode & 0o777
  return found
}

/**
 * 检查整写一个文件的顺序：内容落盘之后才换到原名上，换完再同步目录。
 * `meanwhile` 是另一次完整的写入：不等落盘就往下走的实现，在它做完之前早该走到了
 */
export async function expectSyncOrder(
  path: string,
  write: () => Promise<unknown>,
  meanwhile: () => Promise<unknown>,
): Promise<void> {
  const prototype = await fileHandlePrototype()
  const { datasync, sync } = prototype
  const before = await readFile(path, 'utf8')
  const reached = gate()
  const released = gate()
  vi.spyOn(prototype, 'datasync').mockImplementationOnce(async function (this: FileHandle) {
    reached.open()
    await released.opened
    await datasync.call(this)
  })
  let resolved = false
  const written = write().then(() => (resolved = true))
  await Promise.race([reached.opened, written])
  await meanwhile()
  expect(resolved).toBe(false)
  expect(await readFile(path, 'utf8')).toBe(before)

  let atDirectorySync: string | undefined
  vi.spyOn(prototype, 'sync').mockImplementationOnce(async function (this: FileHandle) {
    atDirectorySync = await readFile(path, 'utf8')
    await sync.call(this)
  })
  released.open()
  await written
  expect(atDirectorySync).toBeDefined()
  expect(atDirectorySync).not.toBe(before)
}
