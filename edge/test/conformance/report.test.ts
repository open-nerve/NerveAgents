import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { EdgeError } from '../../src/errors.js'
import {
  settled,
  ModeNotFound,
  NotDone,
  TurnFailed,
  Unexpected,
} from '../../conformance/harness.js'
import { choose, reasonOf, result, versions, finish } from '../../conformance/report.js'

it('only accepts known checks once and keeps their declaration order', () => {
  const checks = [{ name: 'first' }, { name: 'second' }]
  expect(choose(checks, [])).toEqual(checks)
  expect(choose(checks, ['second', 'first'])).toEqual(checks)
  expect(choose(checks, ['second'])).toEqual([checks[1]])
  expect(choose(checks, ['missing'])).toBeUndefined()
  expect(choose(checks, ['first', 'first'])).toBeUndefined()
  expect(choose(checks, ['first', 'missing'])).toBeUndefined()
})

it('hides driver error name, message, cause and unrecognized data', () => {
  const marker = randomUUID()
  const error = new Error(marker, { cause: new Error(marker) })
  error.name = marker
  expect(reasonOf(error)).toBe('unexpected error')
  expect(reasonOf({ name: marker })).toBe('unexpected error')
  expect(reasonOf(new EdgeError('agent_not_signed_in', marker))).toBe(
    'unexpected error agent_not_signed_in',
  )
  for (const kind of [ModeNotFound, NotDone, TurnFailed, Unexpected]) {
    expect(reasonOf(new kind('our explanation'))).toContain('our explanation')
  }
})

it('only prints version numbers, including when a package or CLI misbehaves', () => {
  expect(versions('codex', '0.179.0', '2.18.0', '0.1.0')).toBe(
    'codex CLI 0.179.0, adapter 2.18.0, edge 0.1.0',
  )
  expect(versions('codex', '0.179.0\nextra', undefined, 'a')).toBe(
    'codex CLI unknown, adapter unknown, edge unknown',
  )
})

it('reports durations, notes and causes without hiding an unsuccessful item', () => {
  expect(result('replay', 1234, ['note'])).toEqual(['passed  replay  1.2 s  note'])
  expect(result('detect', 10, [], 'no CLI')).toEqual(['FAILED  detect  0.0 s', '        no CLI'])
})

it('does not report success when items were skipped, failed or interrupted', () => {
  const checks = [{ name: 'one' }, { name: 'two' }]
  expect(finish(checks, 2, 0, false, 1190)).toEqual({
    lines: ['2 passed, 0 failed', 'Ran 2/2 checks in 1.2 s'],
    exit: 0,
  })
  expect(finish(checks, 1, 1, false, 940)).toEqual({
    lines: ['1 passed, 1 failed', 'Ran 2/2 checks in 0.9 s'],
    exit: 1,
  })
  expect(finish(checks, 1, 0, true, 11831)).toEqual({
    lines: [
      '1 passed, 0 failed',
      'Ran 1/2 checks in 11.8 s',
      'The run was interrupted',
      'Not run: two',
    ],
    exit: 1,
  })
  expect(finish(checks, 1, 0, false, 1).exit).toBe(1)
  expect(finish(checks, 2, 0, true, 1).exit).toBe(1)
})

it('refuses an empty or inconsistent number of checks', () => {
  expect(finish([], 0, 0, false, 0).exit).toBe(1)
  expect(finish([{ name: 'one' }], 2, 0, false, 50).exit).toBe(1)
})

it('reports a timeout even when the check resolves while stopping', async () => {
  const controller = new AbortController()
  const work = new Promise<void>((resolve) =>
    controller.signal.addEventListener('abort', () => resolve()),
  )
  const result = settled(work, controller.signal, 1000)
  const why = new Error('expired')
  controller.abort(why)
  await expect(result).rejects.toBe(why)
  await expect(settled(Promise.resolve(), controller.signal, 1000)).rejects.toBe(why)
  await expect(
    settled(Promise.resolve(), new AbortController().signal, 1000),
  ).resolves.toBeUndefined()
})

it('does not copy arbitrary CLI suffixes into a report', () => {
  const marker = randomUUID()
  expect(versions('codex', '1.2.3-' + marker, '2.3.4', '0.1.0')).not.toContain(marker)
})
