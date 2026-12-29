// 一个会碰到断了的网络盘的程序，由测试打包以后运行。检查几个目录，同时写自己的文件，做完自己结束
import { ChildProcess } from 'node:child_process'
import process from 'node:process'
import { checkDir } from '../../src/checkdir.js'
import { codeOf } from '../../src/errors.js'
import { openCommandStore } from '../../src/store/commands.js'

export interface Task {
  /** 放它自己的文件 */
  dir: string
  paths: string[]
  allowedRoots: string[]
  options?: Parameters<typeof checkDir>[2]
  /** 小进程怎么杀都不结束 */
  immortal?: boolean
}

const { dir, paths, allowedRoots, options, immortal } = JSON.parse(process.argv[2]!) as Task
if (immortal) ChildProcess.prototype.kill = () => true

const checks = paths.map((path) =>
  checkDir(path, allowedRoots, options).then(({ resolvedPath }) => resolvedPath, codeOf),
)
const store = await openCommandStore(dir)
for (let i = 0; i < 10; i++) await store.begin(`c${i}`)
console.log('stored')
console.log(JSON.stringify(await Promise.all(checks)))
