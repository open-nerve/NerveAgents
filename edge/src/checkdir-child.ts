// 检查目录的小进程，由 `checkdir.ts` 启动，每次检查一个。碰到断了的网络盘，访问文件的线程就一直
// 回不来，所以不能在边缘程序自己的进程里做。源码也直接由 Node 运行：只能用它自带的模块。
// 从标准输入读一行问题，写一行答复，然后等着被杀掉
import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { access, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, sep } from 'node:path'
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
 * 真实的位置。不存在的，找到第一个缺失处的父目录：断掉的链接也可能指到范围之外。
 * 缺失处后面的 `..` 走不到，不能靠它推算出一个范围内的位置。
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
  if (!parent?.exists) return parent
  const target = await readlink(`${parent.place}/${basename(path)}`).catch(() => undefined)
  if (target === undefined) return { place: parent.place, exists: false }
  const end = await locate(isAbsolute(target) ? target : `${parent.place}/${target}`)
  return end && { place: end.place, exists: false }
}

/** 每个 `..` 从哪里往回走。开头从主目录往上走的几步不涉及用户指定的目录。 */
function* beforeUp(path: string) {
  const parts = path.split(sep)
  let named = false
  for (const [i, name] of parts.entries()) {
    if (!name || name === '.' || (i === 0 && name === '~')) continue
    if (name !== '..') named = true
    else if (named) yield parts.slice(0, i).join(sep)
  }
}

async function check({ path, allowedRoots, home }: Question): Promise<Answer> {
  // 不用 resolve 或 join：必须先由系统走过链接，才能知道 `..` 指向哪里。
  const absolute = (typed: string) => {
    const full = isAbsolute(typed) ? typed : `${home}/${typed.replace(/^~(?=\/|$)/, '.')}`
    let end = full.length
    while (end > 1 && full[end - 1] === sep) end--
    return full.slice(0, end)
  }
  const roots = allowedRoots.map((root) => realpath(absolute(root)).catch(() => undefined))
  const found = await locate(absolute(path))
  if (!found) return { code: 'dir_not_allowed' }
  const { place, exists } = found
  // 有一项合适就行，不等别的。都不合适、又有一项卡住的，由那边等到时限。
  const allowed = (location: string, ancestor = false) => {
    const within = roots.map(async (root) => {
      const real = await root
      if (real && (isWithin(location, real) || (ancestor && isWithin(real, location)))) return
      throw new Error('outside')
    })
    return Promise.any(within).then(
      () => true,
      () => false,
    )
  }
  if (!(await allowed(place))) return { code: 'dir_not_allowed' }
  // 不能借「范围外的名字/../范围内」试探那个名字存不存在。允许从根的祖先折返。
  for (const prefix of beforeUp(path)) {
    const from = await locate(absolute(prefix))
    if (!from || !(await allowed(from.place, true))) return { code: 'dir_not_allowed' }
    if (!from.exists) break
  }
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
