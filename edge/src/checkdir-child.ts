// 检查目录的小进程，由 `checkdir.ts` 启动，每次检查一个。碰到断了的网络盘，访问文件的线程就一直
// 回不来，所以不能在边缘程序自己的进程里做。源码也直接由 Node 运行：只能用它自带的模块。
// 从标准输入读一行问题，写一行答复，然后等着被杀掉
import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { access, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import process from 'node:process'

export interface Question {
  path: string
  allowedRoots: string[]
  home: string
}

export type Answer =
  { resolvedPath: string } | { code: 'dir_not_found' | 'dir_not_a_directory' | 'dir_not_allowed' }

/** Linux 不接受更长的路径 */
const MAX_PATH_BYTES = 4096

const isWithin = (path: string, root: string) =>
  path === root || path.startsWith(root === sep ? sep : root + sep)

/**
 * 真实的位置。不存在的，是它本来会在的位置：断掉的链接也可能指到范围之外。
 * 进不去的，比如没有权限、链接绕圈，没有位置
 */
async function locate(path: string): Promise<{ place: string; exists: boolean } | undefined> {
  // 不限制的话，下面可能要往上找几十万层
  if (Buffer.byteLength(path) >= MAX_PATH_BYTES) return undefined
  try {
    return { place: await realpath(path), exists: true }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) return undefined
  }
  const parent = await locate(dirname(path))
  if (!parent) return undefined
  const place = join(parent.place, basename(path))
  const target = parent.exists ? await readlink(place).catch(() => undefined) : undefined
  if (target === undefined) return { place, exists: false }
  // 不用 `join`：它按字面去掉 `..`，而系统从链接指到的地方算起
  const end = await locate(isAbsolute(target) ? target : `${parent.place}/${target}`)
  return end && { place: end.place, exists: false }
}

async function check({ path, allowedRoots, home }: Question): Promise<Answer> {
  /** `~` 和相对路径都从主目录算起，结尾的斜杠去掉 */
  const absolute = (typed: string) => resolve(home, typed.replace(/^~(?=\/|$)/, '.'))
  const roots = allowedRoots.map((root) => realpath(absolute(root)).catch(() => undefined))
  const found = await locate(absolute(path))
  if (!found) return { code: 'dir_not_allowed' }
  const { place, exists } = found
  const within = roots.map(async (root) => {
    const real = await root
    if (real === undefined || !isWithin(place, real)) throw new Error('outside')
  })
  // 先看范围：范围之外有什么、没有什么，都不能让人知道。有一项合适就行，不等别的；
  // 都不合适、又有一项卡住的，就没有答复，由那边等到时限
  const allowed = await Promise.any(within).then(
    () => true,
    () => false,
  )
  if (!allowed) return { code: 'dir_not_allowed' }
  const entry = exists ? await stat(place).catch(() => undefined) : undefined
  if (!entry) return { code: 'dir_not_found' }
  if (!entry.isDirectory()) return { code: 'dir_not_a_directory' }
  return access(place, constants.X_OK).then(
    () => ({ resolvedPath: place }),
    () => ({ code: 'dir_not_allowed' }),
  )
}

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
  input += chunk
  if (!input.endsWith('\n')) return
  void check(JSON.parse(input) as Question).then((answer) => {
    process.stdout.write(`${JSON.stringify(answer)}\n`)
  })
})
// 边缘程序没了。有线程卡住的进程自己退出不了，只能杀掉
process.stdin.on('end', () => process.kill(process.pid, 'SIGKILL'))
