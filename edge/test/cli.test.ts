import { describe, expect, it } from 'vitest'
import { runCli } from '../src/cli/main.js'
import pkg from '../package.json' with { type: 'json' }

function capture() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s) },
  }
}

describe('nerveagents-edge', () => {
  it('prints the version', async () => {
    const c = capture()
    expect(await runCli(['--version'], c.io)).toBe(0)
    expect(pkg.version).toBe('0.1.1')
    expect(c.out.join('')).toBe(`${pkg.version} (protocol 3)\n`)
    expect(c.err).toEqual([])
  })

  it('prints usage and returns 0 when given no arguments', async () => {
    const c = capture()
    expect(await runCli([], c.io)).toBe(0)
    expect(c.out.join('')).toContain('Usage: nerveagents-edge')
  })

  it('rejects an unknown command with usage on stderr', async () => {
    const c = capture()
    expect(await runCli(['frobnicate'], c.io)).toBe(2)
    expect(c.err.join('')).toContain('unknown command')
    expect(c.err.join('')).toContain('Usage: nerveagents-edge')
    expect(c.out).toEqual([])
  })
})

it('lists every management command on --help and never runs it', async () => {
  const c = capture()
  expect(await runCli(['--help'], c.io)).toBe(0)
  for (const command of [
    'enroll',
    'install-service',
    'run',
    'logs',
    'upgrade',
    'run --confirm-upgrade',
    'upgrade --manual --yes',
    'status',
    'uninstall',
  ]) {
    expect(c.out.join('')).toContain(command)
  }
  expect(c.err).toEqual([])
})

it.each([
  ['--version', 'more'],
  ['--help', 'extra'],
  ['run', 'invalid'],
  ['run', '--confirm-upgrade', '--confirm-upgrade'],
  ['upgrade', '--manual'],
  ['upgrade', '--manual', '--yes', '--yes'],
  ['upgrade', '--manual', '--other'],
  ['status', '--more'],
  ['logs', '--more'],
  ['uninstall', '--all'],
  ['install-service', '--extra'],
  ['upgrade', '--yes', '--yes'],
  ['enroll'],
  ['enroll', '--server=https://center.test'],
  ['enroll', '--code='],
  ['enroll', '--server=https://center.test', '--server=https://center.test'],
  ['enroll', '--insecure', '--insecure'],
])('rejects bad arguments to %s before doing any work', async (...args) => {
  const c = capture()
  // Only invalid invocations. No real service or personal directory is accessed.
  expect(await runCli(args, c.io)).toBe(2)
  expect(c.err.join('')).toContain('Usage:')
  expect(c.out).toEqual([])
})

it('does not repeat credentials mistakenly passed in the command line', async () => {
  const unexpected = crypto.randomUUID()
  for (const args of [[unexpected], ['enroll', '--code=' + unexpected, '--extra']]) {
    const c = capture()
    expect(await runCli(args, c.io)).toBe(2)
    expect(c.err.join('').includes(unexpected)).toBe(false)
  }
})
