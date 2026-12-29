#!/usr/bin/env node
import { runCli } from './main.js'

const code = await runCli(process.argv.slice(2), {
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
})
// run 退出时可能还有卡在网络盘上的目录检查。其余命令让 Node 排空输出，
// 日志重定向到管道时尤其不能提前退出。
if (process.argv[2] === 'run') process.exit(code)
process.exitCode = code
