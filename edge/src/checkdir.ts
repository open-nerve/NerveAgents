// 用户在网页上填的目录能不能用。允许范围在本机的配置里，中心也不能越过。
// 路径里有用户写的字，报错里不能带
import { constants } from 'node:fs'
import { access, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { EdgeError } from './errors.js'

/** Linux 不接受更长的路径 */
const MAX_PATH_BYTES = 4096

const notAllowed = () =>
  new EdgeError(
    'dir_not_allowed',
    'the directory is outside the allowed range, or this user cannot enter it',
  )

/** `~` 和相对路径都从主目录算起，结尾的斜杠去掉 */
const absolute = (path: string) => resolve(homedir(), path.replace(/^~(?=\/|$)/, '.'))

const isWithin = (path: string, root: string) =>
  path === root || path.startsWith(root === sep ? sep : root + sep)

/** 真实的位置。不存在的，是它本来会在的位置：断掉的链接也可能指到范围之外 */
async function locate(path: string): Promise<{ place: string; exists: boolean }> {
  // 不限制的话，下面可能要往上找几十万层
  if (Buffer.byteLength(path) >= MAX_PATH_BYTES) throw notAllowed()
  try {
    return { place: await realpath(path), exists: true }
  } catch (error) {
    // 别的错误，比如没有权限、链接绕圈，都是进不去
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) throw notAllowed()
  }
  const parent = await locate(dirname(path))
  const place = join(parent.place, basename(path))
  const target = parent.exists ? await readlink(place).catch(() => undefined) : undefined
  if (target === undefined) return { place, exists: false }
  // 不用 `join`：它按字面去掉 `..`，而系统从链接指到的地方算起
  const next = isAbsolute(target) ? target : `${parent.place}/${target}`
  return { place: (await locate(next)).place, exists: false }
}

/** 返回真实路径。检查之后目录还可能变，这里管不了 */
export async function checkDir(
  path: string,
  allowedRoots: string[],
): Promise<{ resolvedPath: string }> {
  const { place, exists } = await locate(absolute(path))
  const roots = await Promise.all(
    allowedRoots.map((root) => realpath(absolute(root)).catch(() => undefined)),
  )
  // 先看范围：范围之外有什么、没有什么，都不能让人知道
  if (!roots.some((root) => root !== undefined && isWithin(place, root))) throw notAllowed()
  const found = exists ? await stat(place).catch(() => undefined) : undefined
  if (!found) throw new EdgeError('dir_not_found', 'the directory does not exist')
  if (!found.isDirectory()) throw new EdgeError('dir_not_a_directory', 'this is not a directory')
  await access(place, constants.X_OK).catch(() => {
    throw notAllowed()
  })
  return { resolvedPath: place }
}
