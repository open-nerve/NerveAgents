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
import {
  createBench,
  ModeNotFound,
  NotDone,
  TurnFailed,
  Unexpected,
  within,
  type Process,
} from './harness.js'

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

/** 没过的原因。不是我们自己写的说明就只给种类：里面可能有 agent 说的内容 */
function reasonOf(error: unknown): string {
  if (error instanceof Unexpected) return `not as expected: ${error.message}`
  if (error instanceof NotDone) return `the agent did not do what it was asked: ${error.message}`
  if (error instanceof TurnFailed) return `the turn failed: ${error.message}`
  if (error instanceof ModeNotFound) return `permission mode not found: ${error.message}`
  if (error instanceof EdgeError) return `unexpected error ${error.code}`
  return `unexpected ${error instanceof Error ? error.name : 'error'}`
}

/** 按了 Ctrl-C，或者终端关了：手上这一项停下、收拾干净，后面的不做了 */
const interrupt = new AbortController()
const stopped = () => new EdgeError('internal', 'the check was stopped')
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => interrupt.abort(stopped()))
}

/** 只用在留下来的进程上：都是我们起的 */
function kill({ pid }: Process): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // 刚好没了
  }
}

/** 等 `work`，`signal` 中止之后只再给它一点时间自己停下 */
async function settled(work: Promise<void>, signal: AbortSignal): Promise<void> {
  const aborted = new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve())
  })
  await Promise.race([work, aborted])
  await within('a stopped check ends', CLOSE_MS, work)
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
  const timer = setTimeout(() => tooLong.abort(stopped()), CHECK_MS)
  const signal = AbortSignal.any([interrupt.signal, tooLong.signal])
  const bench = await createBench({ agent, driver, root, signal, note })
  const problems: string[] = []
  await settled(check.run(bench), signal).catch((error: unknown) => {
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
  left.forEach(kill)
  return problems.length > 0 ? problems.join('; ') : undefined
}

async function main([kind, ...names]: string[]): Promise<number> {
  const profileOf = Object.entries(agentProfiles).find(([name]) => name === kind)?.[1]
  const chosen = names.length > 0 ? checks.filter(({ name }) => names.includes(name)) : checks
  if (!profileOf || chosen.length < names.length) {
    print(`Usage: conformance <${Object.keys(agentProfiles).join('|')}> [check...]`)
    print(`Checks: ${checks.map(({ name }) => name).join(' ')}`)
    return 2
  }
  const profile = profileOf({})
  const driver = createAcpDriver(profile)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-conformance-')))
  let passed = 0
  let failed = 0
  try {
    for (const check of chosen) {
      if (interrupt.signal.aborted) break
      const startedAt = performance.now()
      const notes: string[] = []
      const note = (text: string) => void notes.push(text)
      const problem = await runCheck(check, driver, profile.kind, join(root, check.name), note)
      const seconds = ((performance.now() - startedAt) / 1000).toFixed(1)
      const line = [problem ? 'FAILED' : 'passed', check.name, `${seconds} s`, ...notes]
      print(line.join('  '))
      if (problem) print(`        ${problem}`)
      if (problem) failed++
      else passed++
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  const cli = await readCli(profile, VERSION_TIMEOUT_MS)
  const version = (cli.installed && cli.version) || 'unknown'
  const skipped = chosen.length - passed - failed
  const interrupted = interrupt.signal.aborted
  print(`${passed} passed, ${failed} failed`)
  if (interrupted)
    print(`The run was interrupted, ${skipped} of ${chosen.length} checks did not run`)
  print(`${profile.kind} CLI ${version}, adapter ${adapterVersion(profile)}, edge ${pkg.version}`)
  return failed > 0 || interrupted ? 1 : 0
}

process.exitCode = await main(process.argv.slice(2))
