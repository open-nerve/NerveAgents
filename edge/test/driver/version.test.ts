import { chmod, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compareVersions, parseVersion, readCli } from '../../src/driver/version.js'
import { alive, cleanup, fake, profileOf, slow } from './helpers.js'

afterEach(cleanup)

describe('compareVersions', () => {
  it.each([
    ['0.179.0', '0.179.0', 0],
    ['0.166.0', '0.179.0', -1],
    ['0.200.0', '0.179.0', 1],
    ['0.9.0', '0.10.0', -1],
    ['1.0.0-beta.1', '1.0.0', -1],
    ['1.0.0', '1.0.0-beta.1', 1],
    ['1.0.0-alpha', '1.0.0-beta', -1],
    ['1.0.0-beta.2', '1.0.0-beta.11', -1],
    ['1.0.0-beta', '1.0.0-beta.1', -1],
    ['1.0.0-1', '1.0.0-alpha', -1],
    ['1.0.0+build.2', '1.0.0+build.1', 0],
    ['1.2', '1.2.0', 0],
  ] as const)('%s against %s is %i', (a, b, result) => {
    expect(compareVersions(a, b)).toBe(result)
  })
})

describe('parseVersion', () => {
  it.each([
    ['codex-cli 0.179.0\n', '0.179.0'],
    ['2.1.358 (Claude Code)', '2.1.358'],
    ['v1.0.0-beta.1 then 2.0.0', '1.0.0-beta.1'],
    ['warning: took 1.5s\ncodex-cli 0.179.0\n', '0.179.0'],
    ['warning: cannot reach 127.0.0.1\ncodex-cli 0.179.0\n', '0.179.0'],
    ['updated to 0.179.0.', '0.179.0'],
    ['took 1.5s on 127.0.0.1', undefined],
    ['1.2.3.4', undefined],
    ['no version here', undefined],
    ['', undefined],
  ])('reads %j', (output, version) => {
    expect(parseVersion(output)).toBe(version)
  })
})

describe('readCli', { timeout: 20_000 }, () => {
  async function cli(body: string) {
    const f = await fake()
    await writeFile(f.cliPath, `#!/bin/sh\n${body}\n`)
    await chmod(f.cliPath, 0o755)
    return f
  }

  it('asks the CLI for its version', async () => {
    const f = await fake({ cliVersion: '0.179.0' })
    expect(await readCli(profileOf(f), 5000)).toEqual({ installed: true, version: '0.179.0' })
  })

  it('says not installed when there is no such program', async () => {
    const f = await fake()
    const profile = { ...profileOf(f), cliPath: join(f.dir, 'missing') }
    expect(await readCli(profile, 5000)).toEqual({ installed: false })
  })

  it.each([
    ['prints something else', 'echo hello'],
    ['fails', 'echo 1.2.3; exit 1'],
    ['prints too much', 'head -c 1000000 /dev/zero; echo 1.2.3'],
  ])('says installed without a version when the CLI %s', async (_name, body) => {
    const f = await cli(body)
    expect(await readCli(profileOf(f), 5000)).toEqual({ installed: true })
  })

  it('gives the CLI no input', async () => {
    const f = await cli('cat; echo 1.2.3')
    expect(await readCli(profileOf(f), 5000)).toEqual({ installed: true, version: '1.2.3' })
  })

  it('kills a CLI that hangs, and what it started', async () => {
    const f = await cli('sleep 60 &\necho "$$ $!" > "$0.pids"\nwait')
    expect(await readCli(profileOf(f), 2000)).toEqual({ installed: true })
    const pids = (await readFile(`${f.cliPath}.pids`, 'utf8')).trim().split(' ').map(Number)
    expect(pids).toHaveLength(2)
    await vi.waitFor(async () => {
      expect(await Promise.all(pids.map(alive))).toEqual([false, false])
    }, slow)
  })
})
