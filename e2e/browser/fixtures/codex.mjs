#!/usr/bin/env node
// 接入时由安装包里的真实 ACP 适配器询问 CLI 是否已登录。派活才使用剧本。
import process from 'node:process'
import { createInterface } from 'node:readline'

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
    const { id, method } = JSON.parse(line)
    if (id === undefined) continue
    const result = answers[method] ?? { data: [], nextCursor: null }
    process.stdout.write(JSON.stringify({ id, result }) + '\n')
  }
}
