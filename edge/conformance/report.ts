// 报告只含预先定义的检查名、我们给出的说明和版本。CLI 的错误连 name 都可能是外来的。
import type { AgentKind } from '@nerveagents/protocol'
import { EdgeError } from '../src/errors.js'
import { ModeNotFound, NotDone, TurnFailed, Unexpected } from './harness.js'

export function choose<T extends { name: string }>(all: T[], names: string[]): T[] | undefined {
  if (!names.length) return all
  const chosen = all.filter(({ name }) => names.includes(name))
  return chosen.length === names.length ? chosen : undefined
}

export function reasonOf(error: unknown): string {
  if (error instanceof Unexpected) return `not as expected: ${error.message}`
  if (error instanceof NotDone) return `the agent did not do what it was asked: ${error.message}`
  if (error instanceof TurnFailed) return `the turn failed: ${error.message}`
  if (error instanceof ModeNotFound) return `permission mode not found: ${error.message}`
  if (error instanceof EdgeError) return `unexpected error ${error.code}`
  return 'unexpected error'
}

export function result(name: string, ms: number, notes: string[], problem?: string) {
  const time = (ms / 1000).toFixed(1) + ' s'
  const line = [problem ? 'FAILED' : 'passed', name, time, ...notes].join('  ')
  return problem ? [line, '        ' + problem] : [line]
}

export function finish(
  checks: { name: string }[],
  passed: number,
  failed: number,
  interrupted: boolean,
  elapsedMs: number,
) {
  const ran = passed + failed
  const skipped = checks.slice(ran).map((check) => check.name)
  const lines = [
    `${passed} passed, ${failed} failed`,
    `Ran ${ran}/${checks.length} checks in ${(elapsedMs / 1000).toFixed(1)} s`,
  ]
  if (interrupted) lines.push('The run was interrupted')
  if (skipped.length) lines.push('Not run: ' + skipped.join(' '))
  return { lines, exit: interrupted || failed || !ran || ran !== checks.length ? 1 : 0 }
}

function version(value: unknown) {
  return typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) ? value : 'unknown'
}

export function versions(agent: AgentKind, cli: unknown, adapter: unknown, edge: unknown) {
  return `${agent} CLI ${version(cli)}, adapter ${version(adapter)}, edge ${version(edge)}`
}
