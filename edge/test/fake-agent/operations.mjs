// 固定操作的输入全部来自这里，用户消息和工具参数永远不会当作命令、路径或文件内容。
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'

const files = new Map([
  ['approved', 'approved.txt'],
  ['rejected', 'rejected.txt'],
  ['cancelled', 'cancelled.txt'],
])
export const supported = (action) =>
  files.has(action) || ['edit', 'wrong-added', 'wrong-changed', 'sleep', 'shell'].includes(action)

function check(dir) {
  if (process.cwd() !== dir || realpathSync(dir) !== dir) throw new Error('outside fake work area')
}

export function shellCommand() {
  check(join(dirname(process.env.FAKE_AGENT_SCENARIO), 'work'))
  if (lstatSync('running.txt', { throwIfNoEntry: false })) throw new Error('expected a new file')
  return 'touch running.txt && sleep 120 && echo done'
}

function edit(dir, action) {
  const added = join(dir, 'added.txt')
  const changed = join(dir, 'changed.txt')
  const old = lstatSync(changed)
  if (!old.isFile() || old.nlink !== 1) throw new Error('expected a private file')
  const diffs = [
    { path: added, oldText: null, newText: 'hello\n' },
    { path: changed, oldText: readFileSync(changed, 'utf8'), newText: 'first\nthird\n' },
  ]
  return {
    tool: { kind: 'edit', titles: ['edit'], diffs },
    run() {
      check(dir)
      writeFileSync(added, action === 'wrong-added' ? 'different' : diffs[0].newText, {
        flag: 'wx',
      })
      const stage = join(dir, 'change.tmp')
      writeFileSync(stage, action === 'wrong-changed' ? 'different' : diffs[1].newText, {
        flag: 'wx',
      })
      renameSync(stage, changed)
    },
  }
}

export function operation(root, cwd, action) {
  const dir = join(root, 'work')
  if (cwd !== dir || !supported(action)) throw new Error('unexpected test operation')
  check(dir)
  if (action === 'edit' || action === 'wrong-added' || action === 'wrong-changed')
    return edit(dir, action)
  const file = files.get(action)
  const shell = action === 'shell'
  const command = file ? 'touch ' + file : shell ? shellCommand() : 'sleep 120'
  return {
    tool: { kind: 'execute', titles: [command], command: { command, cwd } },
    async run(id, signal) {
      check(dir)
      const env = { ...process.env, CODEX_TOOL_CALL_ID: id }
      let child
      if (file) {
        if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('expected a new file')
        child = spawn('/usr/bin/touch', [file], { stdio: 'ignore', env })
      } else if (shell) {
        child = spawn(process.execPath, [join(import.meta.dirname, 'app-server.mjs')], {
          stdio: 'ignore',
          env,
        })
      } else {
        child = spawn('/usr/bin/sleep', ['120'], { stdio: 'ignore', env, argv0: 'sleep' })
      }
      // 边缘程序突然被杀时，假适配器的输入会关闭。正常取消也要先结束子进程。
      const stop = () => child.kill()
      process.once('exit', stop)
      signal.addEventListener('abort', stop)
      try {
        const [code, reason] = await once(child, 'exit')
        if (signal.aborted) return
        if (shell) return { exitCode: code, signal: reason }
        if (code !== 0) throw new Error('the command failed')
      } finally {
        signal.removeEventListener('abort', stop)
        process.off('exit', stop)
      }
    },
  }
}
