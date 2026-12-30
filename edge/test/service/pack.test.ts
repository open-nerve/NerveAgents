import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { PROTOCOL_VERSION } from '@nerveagents/protocol'
import pkg from '../../package.json' with { type: 'json' }
import { checkDir } from '../../src/checkdir.js'

const run = promisify(execFile)
const adapter = '@agentclientprotocol/codex-acp'
const top = await mkdtemp(join(tmpdir(), 'nerveagents-pack-'))
const output = join(top, 'release')
const file = join(output, 'package.tgz')
const unpacked = join(top, '解开 的包')
const isolated = {
  cwd: top,
  env: { HOME: top, PATH: dirname(process.execPath), NODE_OPTIONS: '--no-global-search-paths' },
  timeout: 10_000,
}

afterAll(() => rm(top, { recursive: true, force: true }))

// 走和发布时相同的入口。只写这一轮的临时目录，不动开发者的 dist 或 release。
async function pack() {
  await run('pnpm', ['run', 'pack:release', '--out-dir', output])
  return readFile(file)
}

beforeAll(async () => {
  await pack()
  await mkdir(unpacked)
  await run('tar', ['-xzf', file, '-C', unpacked])
}, 30_000)

it('starts outside the workspace and includes the separate directory checker', async () => {
  const { stdout } = await run(join(unpacked, 'dist/cli.js'), ['--version'], isolated)
  expect(stdout).toBe(`${pkg.version} (protocol ${PROTOCOL_VERSION})\n`)
  const command = [process.execPath, join(unpacked, 'dist/checkdir-child.js')]
  expect(await checkDir(unpacked, [top], { command })).toEqual({ resolvedPath: unpacked })
})

it('ships the pinned adapter and its runtime metadata, without installing Codex', async () => {
  const local = createRequire(join(unpacked, 'dist/cli.js'))
  const entry = local.resolve(adapter)
  expect(entry).toBe(join(unpacked, 'node_modules', adapter, 'dist/index.js'))
  const manifest = local(`${adapter}/package.json`)
  expect(manifest.minimumCodexVersion).toMatch(/^\d+\.\d+\.\d+$/)
  expect(manifest.version).toBe(pkg.dependencies[adapter])
  // 相同版本的上游原包没有这层转发。发布包也必须包含锁文件指定的补丁。
  const bundled = await readFile(entry)
  expect(bundled.includes('commandAction: commandActions[0].type')).toBe(true)
  expect(bundled.equals(await readFile(createRequire(import.meta.url).resolve(adapter)))).toBe(true)
  const { stdout } = await run(process.execPath, [entry, '--version'], isolated)
  expect(stdout.trim()).toBe(`${adapter} ${pkg.dependencies[adapter]}`)
  const { stdout: entries } = await run('tar', ['-tzf', file])
  expect(entries).not.toMatch(/@openai\/codex|\.pnpm\/|\b(?:test|src|fixtures)\/|\.map$/m)
})

it('contains only ordinary files and directories, with normalized owners and no local paths', async () => {
  const { stdout } = await run('tar', ['--numeric-owner', '-tvzf', file])
  for (const line of stdout.trim().split('\n')) {
    expect(line).toMatch(/^[-d][rwx-]{9}\s+0\/0\s/)
  }
  const bytes = gunzipSync(await readFile(file))
  expect(bytes.includes(process.cwd())).toBe(false)
  expect(bytes.includes(top)).toBe(false)
})

it('includes the notices for code bundled from dependencies, without contact addresses', async () => {
  const licenses = join(unpacked, 'licenses')
  for (const name of [
    'sdk',
    'ws',
    'zod',
    'ajv',
    'fast-deep-equal',
    'fast-uri',
    'json-schema-traverse',
  ]) {
    const notice = await readFile(join(licenses, name), 'utf8')
    expect(notice).toMatch(/copyright/i)
    expect(notice).not.toMatch(/\S+@\S+\.\S+/)
  }
})

it('leaves no staging directory and rejects unexpected switches before writing', async () => {
  await expect(
    run('pnpm', ['run', 'pack:release', '--out-dir', output, '--extra']),
  ).rejects.toThrow()
  expect((await readdir(output)).sort()).toEqual(['package.sha256', 'package.tgz'])
}, 30_000)

it('matches the version and checksum and rebuilds byte for byte', async () => {
  const manifest = JSON.parse(await readFile(join(unpacked, 'package.json'), 'utf8'))
  expect(manifest).toMatchObject({
    name: pkg.name,
    version: pkg.version,
    type: 'module',
    bin: pkg.bin,
  })
  expect(manifest).not.toHaveProperty('devDependencies')
  expect(await readFile(join(unpacked, 'RELEASE'), 'utf8')).toBe(pkg.version + '\n')
  const first = await readFile(file)
  const digest = createHash('sha256').update(first).digest('hex')
  expect(await readFile(join(output, 'package.sha256'), 'utf8')).toBe(digest + '\n')
  expect((await pack()).equals(first)).toBe(true)
}, 30_000)
