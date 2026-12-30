// 真实 agent 检查的入口：conformance <agent> [检查项...]
// 用机器上已登录的 CLI，会消耗额度，所以不进 make check
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { clearTimeout, setTimeout } from 'node:timers'
import { agentProfiles } from '../src/agents/index.js'
import { createAcpDriver } from '../src/driver/acp/acp-driver.js'
import type { AgentDriver, AgentProfile } from '../src/driver/types.js'
import { readCli, VERSION_TIMEOUT_MS } from '../src/driver/version.js'
import { EdgeError } from '../src/errors.js'
import pkg from '../package.json' with { type: 'json' }
import { checks, type Check } from './checks.js'
import { createBench, settled, within } from './harness.js'
import { choose, finish, reasonOf, result, versions } from './report.js'

const CHECK_MS = 10 * 60_000
const CLOSE_MS = 30_000

const print = (line: string) => void process.stdout.write(`${line}\n`)
// 终端关掉以后没有地方可写，照样要收拾干净
process.stdout.on('error', () => {})

/** 适配器所在的包的版本 */
function adapterVersion({ adapterCommand }: AgentProfile): string {
  for (let dir = dirname(adapterCommand.at(-1) ?? ''); dir !== dirname(dir); dir = dirname(dir)) {
    const path = join(dir, 'package.json')
    if (!existsSync(path)) continue
    const { version } = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }
    return String(version)
  }
  return 'unknown'
}

/** 按了 Ctrl-C，或者终端关了：手上这一项停下、收拾干净，后面的不做了 */
const interrupt = new AbortController()
const stopped = () => new EdgeError('internal', 'the check was stopped')
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => interrupt.abort(stopped()))
}

/** 做一项，在它自己的目录里。返回没过的原因，过了返回 undefined */
async function runCheck(
  check: Check,
  driver: AgentDriver,
  agent: AgentProfile['kind'],
  root: string,
  note: (text: string) => void,
): Promise<string | undefined> {
  const tooLong = new AbortController()
  const timer = setTimeout(() => tooLong.abort(stopped()), CHECK_MS).unref()
  const signal = AbortSignal.any([interrupt.signal, tooLong.signal])
  const bench = await createBench({ agent, driver, root, signal, note })
  const problems: string[] = []
  await settled(check.run(bench), signal, CLOSE_MS).catch((error: unknown) => {
    // 叫停之后它抛出什么都不算数
    if (interrupt.signal.aborted) problems.push('interrupted')
    else if (tooLong.signal.aborted) problems.push(`not finished in ${CHECK_MS / 60_000} minutes`)
    else problems.push(reasonOf(error))
  })
  clearTimeout(timer)
  await within('everything can be closed', CLOSE_MS, bench.close()).catch((error: unknown) =>
    problems.push(reasonOf(error)),
  )
  const left = bench.processes()
  if (left.length > 0) problems.push('processes were left behind')
  const untouched = left.filter((target) => !bench.kill(target))
  if (untouched.length) problems.push('could not verify or stop all remaining processes')
  return problems.length > 0 ? problems.join('; ') : undefined
}

async function main([kind, ...names]: string[]): Promise<number> {
  const profileOf = Object.entries(agentProfiles).find(([name]) => name === kind)?.[1]
  const chosen = choose(checks, names)
  if (!profileOf || !chosen) {
    print(`Usage: conformance <${Object.keys(agentProfiles).join('|')}> [check...]`)
    print(`Checks: ${checks.map(({ name }) => name).join(' ')}`)
    return 2
  }
  const profile = profileOf({})
  const driver = createAcpDriver(profile)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-conformance-')))
  const begin = performance.now()
  let passed = 0
  let failed = 0
  try {
    for (const check of chosen) {
      if (interrupt.signal.aborted) break
      const startedAt = performance.now()
      const notes: string[] = []
      const note = (text: string) => void notes.push(text)
      const problem = await runCheck(check, driver, profile.kind, join(root, check.name), note)
      result(check.name, performance.now() - startedAt, notes, problem).forEach(print)
      if (problem) failed++
      else passed++
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  const cli = await readCli(profile, VERSION_TIMEOUT_MS)
  const summary = finish(
    chosen,
    passed,
    failed,
    interrupt.signal.aborted,
    performance.now() - begin,
  )
  summary.lines.forEach(print)
  print(versions(profile.kind, cli.installed && cli.version, adapterVersion(profile), pkg.version))
  return summary.exit
}

process.exitCode = await main(process.argv.slice(2)).catch((error: unknown) => {
  print('The check program could not finish: ' + reasonOf(error))
  return 1
})
