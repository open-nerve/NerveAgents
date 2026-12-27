// 本机存储的几个文件共用的部分
import {
  link,
  mkdir,
  chmod,
  open,
  readdir,
  readFile,
  rename,
  rm,
  type FileHandle,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { EdgeError } from '../errors.js'

const ID = /^[A-Za-z0-9_-]{1,64}$/

/** 编号来自网络另一头，又要用来当文件名 */
export function checkId(id: string): void {
  if (!ID.test(id)) throw new EdgeError('invalid_request', 'invalid id')
}

/** 把文件系统的错误换成 `storage_error`。原来的说明里带完整路径，只留错误代号 */
export async function guard<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof EdgeError) throw error
    const { code } = error as NodeJS.ErrnoException
    throw new EdgeError('storage_error', `cannot access ${what}: ${code ?? 'unknown error'}`)
  }
}

/** 同一个键的任务按调用顺序一个接一个执行 */
export function keyedQueue() {
  const tails = new Map<string, Promise<unknown>>()
  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(task)
    const tail: Promise<unknown> = run
      .catch(() => {})
      .then(() => {
        if (tails.get(key) === tail) tails.delete(key)
      })
    tails.set(key, tail)
    return run
  }
}

async function withHandle(
  path: string,
  flags: string,
  use: (handle: FileHandle) => Promise<void>,
): Promise<void> {
  const handle = await open(path, flags, 0o600)
  try {
    await use(handle)
  } finally {
    await handle.close()
  }
}

/** 新建、改名、删除之后要同步目录，断电后才算数 */
const syncDir = (dir: string) => withHandle(dir, 'r', (handle) => handle.sync())

/** 磁盘快满时一次只写得进一部分，再写才报错 */
async function writeAll(handle: FileHandle, data: Buffer, position: number): Promise<void> {
  for (let done = 0; done < data.length;) {
    const { bytesWritten } = await handle.write(data, done, data.length - done, position + done)
    done += bytesWritten
  }
}

/** 整个写一个文件：要么是原来的内容，要么是新的 */
export async function writeWhole(path: string, data: string): Promise<void> {
  const temporary = `${path}.tmp`
  try {
    await withHandle(temporary, 'w', async (handle) => {
      await writeAll(handle, Buffer.from(data), 0)
      await handle.datasync()
    })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  await syncDir(dirname(path))
}

/** 接在前 `size` 个字节后面。超出的部分是上次没写成的半行，先截掉 */
export async function appendAt(path: string, data: string, size: number): Promise<void> {
  await withHandle(path, 'r+', async (handle) => {
    await handle.truncate(size)
    try {
      await writeAll(handle, Buffer.from(data), size)
      await handle.datasync()
    } catch (error) {
      // 马上截掉；这次也失败的话，下一次写之前还会再截
      await handle.truncate(size).catch(() => {})
      throw error
    }
  })
}

export async function removeFile(path: string): Promise<void> {
  await rm(path, { force: true })
  await syncDir(dirname(path))
}

/** 给损坏的文件另起一个名字留着，不覆盖以前留下的。原名还在，由调用方替换或删除 */
export async function keepAside(path: string): Promise<void> {
  const name = `${path}.damaged-${Date.now()}`
  for (let n = 0; ; n++) {
    try {
      await link(path, n === 0 ? name : `${name}-${n}`)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  await syncDir(dirname(path))
}

/** 建好目录，清掉上次没写完的临时文件，返回里面各个文件的编号。别的文件不碰 */
export async function openDir(dir: string, extension: 'json' | 'jsonl'): Promise<string[]> {
  const path = resolve(dir)
  const created = await mkdir(path, { recursive: true, mode: 0o700 })
  await chmod(path, 0o700)
  if (created !== undefined) {
    // 新建的每一层都要在上一层里落盘
    for (let at = path; at !== dirname(created); at = dirname(at)) await syncDir(dirname(at))
  }
  const ids: string[] = []
  for (const name of await readdir(dir)) {
    const [id = '', ...rest] = name.split('.')
    if (!ID.test(id)) continue
    const suffix = rest.join('.')
    if (suffix === extension) ids.push(id)
    else if (suffix === `${extension}.tmp`) await rm(join(dir, name), { force: true })
  }
  return ids
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** 读一个目录里一条一个文件的记录。内容不对的改名留着，编号记进 `damaged` */
export async function openJsonDir<T>(
  dir: string,
  parse: (id: string, value: unknown) => T | undefined,
): Promise<{ entries: Map<string, T>; damaged: string[] }> {
  const entries = new Map<string, T>()
  const damaged: string[] = []
  for (const id of await openDir(dir, 'json')) {
    const path = join(dir, `${id}.json`)
    const entry = parse(id, parseJson(await readFile(path, 'utf8')))
    if (entry !== undefined) {
      entries.set(id, entry)
      continue
    }
    await keepAside(path)
    await removeFile(path)
    damaged.push(id)
  }
  return { entries, damaged }
}
