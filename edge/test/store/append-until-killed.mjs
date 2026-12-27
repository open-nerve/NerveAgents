// 不停地往暂存里追加并报告编号，直到被杀掉。直接运行 TypeScript 源码
import { writeSync } from 'node:fs'
import { registerHooks } from 'node:module'
import process from 'node:process'

// 源码里互相引用写的是 .js
registerHooks({
  resolve(specifier, context, next) {
    const source = context.parentURL?.endsWith('.ts') && /^\..*\.js$/.test(specifier)
    return next(source ? specifier.replace(/js$/, 'ts') : specifier, context)
  },
})

const { openSpool } = await import('../../src/store/spool.ts')
const spool = await openSpool(process.argv[2])
for (let count = 1; ; count++) {
  const text = 'x'.repeat(Math.floor(Math.random() * 4096) + 1)
  const seq = await spool.append('s1', {
    kind: 'agent_message',
    turnId: 't1',
    at: new Date().toISOString(),
    nativeId: 'm1',
    body: { text },
  })
  writeSync(1, `appended ${seq}\n`)
  // 让被杀的时刻也落在整个替换文件的中途
  if (count % 7 === 0) {
    writeSync(1, `acking ${seq - 3}\n`)
    await spool.ack('s1', seq - 3)
  }
}
