// 在整体启用前，只给恢复专项单独构建一份默认记录新回合的中心。
// 用 Go 的源码替换映射，工作区和发行程序不受影响。T20 删除此文件。
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
let building: Promise<string> | undefined

export function toolServer() {
  return (building ??= build())
}

async function build() {
  const root = fileURLToPath(new URL('../../server', import.meta.url))
  const folder = fileURLToPath(new URL('../dist/tools', import.meta.url))
  const source = join(root, 'internal/sessions/service.go')
  const copy = join(folder, 'service.go')
  const map = join(folder, 'overlay.json')
  const binary = join(folder, 'center')
  const old = await readFile(source, 'utf8')
  const enabled = old.replace('&Service{epoch:', '&Service{trackTools:true,epoch:')
  if (old === enabled) throw new Error('未找到中心的新回合设置')
  await mkdir(folder, { recursive: true })
  await writeFile(copy, enabled)
  await writeFile(map, JSON.stringify({ Replace: { [source]: copy } }))
  await promisify(execFile)(
    'go',
    ['build', '-race', '-overlay', map, '-o', binary, './cmd/nerveagents-server'],
    { cwd: root },
  )
  return binary
}
