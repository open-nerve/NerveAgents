// 只在假 CLI 的独立目录运行。目录读取时记录原内容，详情查询时文件必须已被替换。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'

if (process.argv[2] === '--version') {
  process.stdout.write('codex-cli 0.179.0\n')
  process.exit(0)
}
if (process.argv[2] !== 'app-server' || process.argv[3] !== '--stdio') process.exit(2)
const file = (name) => join(import.meta.dirname, name)
const cwd = file('work')
const problem = readFileSync(file('problem'), 'utf8')
const current = () => readFileSync(join(cwd, 'check.txt'), 'utf8')
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  const reply = (result) => process.stdout.write(JSON.stringify({ id, result }) + '\n')
  if (method === 'initialize') return reply({ userAgent: 'nerveagents/0.179.0 (Linux)' })
  if (method === 'initialized') return
  if (
    !/^[\w-]+$/.test(params.threadId) ||
    !existsSync(file('state/sessions/' + params.threadId + '.json'))
  )
    process.exit(3)
  if (method === 'thread/read' && params.includeTurns === false)
    return reply({ thread: { id: params.threadId, cwd, historyMode: 'paginated', turns: [] } })
  if (method === 'thread/turns/list' && params.itemsView === 'notLoaded') {
    if (!existsSync(file('original'))) writeFileSync(file('original'), current())
    return reply({ data: [{ id: 'turn', items: [], itemsView: 'notLoaded' }], nextCursor: null })
  }
  if (
    method !== 'thread/items/read' ||
    params.turnId !== 'turn' ||
    params.itemIds.length !== 1 ||
    params.itemIds[0] !== 'read-file'
  )
    process.exit(4)
  const original = readFileSync(file('original'), 'utf8')
  if (original === current()) process.exit(5)
  appendFileSync(file('reads'), '1')
  if (problem === 'timeout') return
  if (problem === 'missing') return reply({ data: [] })
  const item = {
    id: 'read-file',
    type: 'commandExecution',
    status: 'completed',
    command: problem === 'wrong-command' ? 'other' : "/bin/bash -lc 'cat -- check.txt'",
    cwd,
    exitCode: problem === 'failed' ? 7 : 0,
    aggregatedOutput: problem === 'changed' ? current() : original,
  }
  reply({ data: [{ turnId: problem === 'wrong-turn' ? 'other' : 'turn', item }] })
})
