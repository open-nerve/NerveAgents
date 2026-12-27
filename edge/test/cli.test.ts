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
    expect(c.out.join('')).toBe(`${pkg.version} (protocol 1)\n`)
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
    expect(c.err.join('')).toContain('unknown command: frobnicate')
    expect(c.err.join('')).toContain('Usage: nerveagents-edge')
    expect(c.out).toEqual([])
  })
})
