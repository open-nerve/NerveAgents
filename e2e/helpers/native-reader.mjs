#!/usr/bin/env node
// 只供同步测试。放在假 CLI 所在的独立目录下，仅模拟目录、原生条目和读取阻塞。
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'

if (process.argv[2] === '--version') {
  process.stdout.write('codex-cli 0.179.0\n')
  process.exit(0)
}
if (process.argv[2] !== 'app-server' || process.argv[3] !== '--stdio') process.exit(1)
const cwd = import.meta.dirname
const file = (name) => join(cwd, name)
const output = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const { method, params, id } = JSON.parse(line)
  if (method === 'initialize')
    return output({ id, result: { userAgent: 'nerveagents/0.179.0 (Linux)' } })
  if (method === 'initialized') return
  if (method === 'thread/read' && !params.includeTurns)
    return output({
      id,
      result: { thread: { id: params.threadId, cwd, turns: [], historyMode: 'paginated' } },
    })
  if (method === 'thread/turns/list' && params.itemsView === 'notLoaded') {
    const turns =
      existsSync(file('execute')) && !existsSync(file('hidden')) ? ['second', 'first'] : ['first']
    return output({
      id,
      result: {
        data: turns.slice(0, params.limit).map((id) => ({ id, itemsView: 'notLoaded', items: [] })),
        nextCursor: null,
      },
    })
  }
  if (method === 'thread/items/read' && params.itemIds.length === 1) {
    const { turnId } = params
    appendFileSync(file('reads'), turnId + '\n')
    // 同回合重号时，原生历史只保留最新结果。冲突后再读会读错，应在发起之前拒绝。
    const latest = existsSync(file('again'))
    if (existsSync(file('block')) && !latest) {
      writeFileSync(file('reading'), String(process.pid))
      return
    }
    const current = latest ? 'second' : turnId
    const command = 'printf ' + current + '\nfixture-input-' + current
    const aggregatedOutput = 'fixture-output-' + current
    const item = {
      type: 'commandExecution',
      id: params.itemIds[0],
      status: 'completed',
      cwd,
      command,
      aggregatedOutput,
      exitCode: 0,
    }
    return output({ id, result: { data: [{ turnId, item }] } })
  }
  process.exit(2)
})
