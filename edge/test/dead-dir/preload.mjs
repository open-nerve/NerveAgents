// 让检查目录的小进程碰到断了的网络盘：名叫 `dead` 的其实是没有人写的命名管道，去看它的真实路径时
// 改成打开它，那个线程就真的卡在系统里。旁边留一个文件，写明哪个进程卡住了
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import process from 'node:process'

const { open, realpath } = fs.promises

fs.promises.realpath = async (path) => {
  const [dead] = /^.*?\/dead(?=\/|$)/.exec(path) ?? []
  if (dead === undefined) return realpath(path)
  fs.writeFileSync(`${dead}.${process.pid}`, '')
  return open(dead)
}
syncBuiltinESMExports()
