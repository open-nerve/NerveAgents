// 假 CLI 被杀后这个命令还在。和真实工具调用一样，由驱动按环境里的两个记号找到它。
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import process from 'node:process'
import { shellCommand } from './operations.mjs'

const command = spawn('/bin/sh', ['-c', shellCommand()], {
  detached: true,
  stdio: 'ignore',
  env: { ...process.env, PATH: '/usr/bin:/bin' },
})
await once(command, 'exit')
