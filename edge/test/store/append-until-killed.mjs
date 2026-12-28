// 不停地往暂存里追加并报告编号，直到被杀掉。直接运行 TypeScript 源码
import { Buffer } from 'node:buffer'
import { writeSync } from 'node:fs'
import { registerHooks } from 'node:module'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'

// 源码里互相引用写的是 .js
registerHooks({
  resolve(specifier, context, next) {
    const source = context.parentURL?.endsWith('.ts') && /^\..*\.js$/.test(specifier)
    return next(source ? specifier.replace(/js$/, 'ts') : specifier, context)
  },
})

/**
 * 写完才返回，所以报告的顺序就是发生的顺序。管道不会等人：测试读得慢、管道满了的时候报 EAGAIN，
 * 等一会儿再写。不能改用 process.stdout.write：它先存在内存里，被杀时没写出去的就丢了
 */
async function report(line) {
  let rest = Buffer.from(`${line}\n`)
  while (rest.length > 0) {
    try {
      rest = rest.subarray(writeSync(1, rest))
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error
      await setTimeout(1)
    }
  }
}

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
  await report(`appended ${seq}`)
  // 让被杀的时刻也落在整个替换文件的中途
  if (count % 7 === 0) {
    await report(`acking ${seq - 3}`)
    await spool.ack('s1', seq - 3)
  }
}
