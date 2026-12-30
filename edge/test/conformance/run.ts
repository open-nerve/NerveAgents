// 在单独的进程中执行一项。检查会查找、甚至强杀自己的子进程，不让它看见测试运行器的其他子进程。
import { join } from 'node:path'
import process from 'node:process'
import { checks } from '../../conformance/checks.js'
import { createBench, within, Unexpected, NotDone, TurnFailed } from '../../conformance/harness.js'
import { codexProfile } from '../../src/agents/codex.js'
import { createAcpDriver } from '../../src/driver/acp/acp-driver.js'
import { stopRemaining } from './cleanup.js'

const [name, root, cliPath, ...adapterCommand] = process.argv.slice(2)
const check = checks.find((check) => check.name === name)
if (!check || !root || !cliPath || !adapterCommand.length) throw new Error('missing test fixture')
// Vitest 被强杀时没有机会执行 finally，管道断开由这里接手。正常结束时让管道随进程关闭。
const interrupted = () => process.exit(1)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, interrupted)
process.once('disconnect', interrupted)
process.channel?.unref()
process.once('exit', () => stopRemaining(root))

const codex = { cliPath, adapterCommand }
const bench = await createBench({
  agent: 'codex',
  driver: createAcpDriver(codexProfile(codex)),
  root,
  signal: AbortSignal.timeout(30_000),
  note() {},
  program: { cli: join(import.meta.dirname, 'cli.js'), codex },
})
try {
  if (!bench.program) throw new Error('missing isolated edge program')
  await check.run(bench)
} catch (error) {
  if (error instanceof Unexpected || error instanceof NotDone || error instanceof TurnFailed)
    process.stdout.write(error.message)
  process.exitCode = 1
} finally {
  await within('the test stops', 15_000, bench.close())
}
if (bench.processes().length) throw new Error('the check left a process behind')
