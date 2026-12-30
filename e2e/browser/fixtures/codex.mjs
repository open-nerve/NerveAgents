#!/usr/bin/env node
// 接入时由安装包里的真实 ACP 适配器询问 CLI 是否已登录。派活才使用剧本。
import { readFileSync, appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import process from 'node:process'
import { createInterface } from 'node:readline'

// 只读取本次测试在独立目录保存的会话。原生输出在条目查询时生成。
async function query(method, params) {
  const state = process.env.FAKE_AGENT_STATE
  if (!state || !/^[a-z0-9-]+$/i.test(params.threadId)) return
  const path = join(state, 'sessions', params.threadId + '.json')
  if (!existsSync(path)) return
  const session = JSON.parse(readFileSync(path, 'utf8'))
  if (session.id !== params.threadId) return
  if (method === 'thread/read' && params.includeTurns === false)
    return { thread: { id: session.id, cwd: session.cwd, historyMode: 'paginated', turns: [] } }
  if (method === 'thread/turns/list' && params.itemsView === 'notLoaded')
    return {
      data: Array.from({ length: Math.min(session.turns, params.limit) }, (_, i) => ({
        id: 'native' + (session.turns - i),
        items: [],
        itemsView: 'notLoaded',
      })),
      nextCursor: null,
    }
  if (method !== 'thread/items/read' || params.itemIds.length !== 1) return
  const itemId = params.itemIds[0]
  let turn
  const entry = session.history.find((e) => {
    if (e.sessionUpdate === 'user_message_chunk') turn = e.messageId.replace(/^user-/, 'native')
    return turn === params.turnId && e.toolCallId === itemId && e.sessionUpdate === 'tool_call'
  })
  if (!entry) return { data: [] }
  appendFileSync(join(state, 'reads'), '1')
  while (existsSync(join(state, 'hold'))) await sleep(20)
  const aggregatedOutput =
    params.turnId === 'native1' && (itemId === 'probe0' || itemId === 'probe1')
      ? 'fixture-history-output' + '中文'.repeat(600000) + 'fixture-history-error'
      : 'fixture-history-output-' + params.turnId
  const item = {
    type: 'commandExecution',
    id: itemId,
    cwd: session.cwd,
    status: 'completed',
    command: entry.rawInput.command,
    exitCode: 0,
    aggregatedOutput,
  }
  return { data: [{ turnId: params.turnId, item }] }
}
const version = 'codex-cli 0.179.0'
if (process.argv[2] === '--version') {
  process.stdout.write(version + '\n')
} else {
  const answers = {
    initialize: {
      userAgent: version,
      platformFamily: 'unix',
      platformOs: 'linux',
      codexHome: process.env.CODEX_HOME,
    },
    'account/read': { account: { type: 'apiKey' }, requiresOpenaiAuth: true },
    'config/read': { config: {}, origins: {} },
    'model/list': { data: [], nextCursor: null },
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) continue
    const result = answers[method] ??
      (method.startsWith('thread/') ? await query(method, params) : undefined) ?? {
        data: [],
        nextCursor: null,
      }
    process.stdout.write(JSON.stringify({ id, result }) + '\n')
  }
}
