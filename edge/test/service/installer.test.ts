import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('../../../deploy/edge/install.sh', import.meta.url))

// 用小包记录两个命令的调用顺序，接入码只在本次子进程间比对。
async function setup(problem = '') {
  const home = await mkdtemp(join(tmpdir(), 'na 安装 '))
  const temp = join(home, 'tmp')
  const dist = join(home, 'dist')
  const requests: string[] = []
  const code = '-' + randomUUID()
  const archive = join(home, 'test.tgz')
  const calls = join(home, 'calls')
  const server = createServer((req, res) => {
    requests.push(req.url!)
    if (problem === 'redirect') return res.writeHead(302, { Location: '/elsewhere' }).end()
    if (problem === 'offline') return res.writeHead(503).end(code)
    if (req.url === '/sub/edge/package.tgz') return res.end(data)
    if (req.url === '/sub/edge/package.sha256') return res.end(sum)
    res.writeHead(404).end()
  })
  onTestFinished(async () => {
    server.closeAllConnections()
    server.close()
    await rm(home, { recursive: true, force: true })
  })
  await mkdir(temp)
  await mkdir(dist)
  await writeFile(
    join(dist, 'cli.js'),
    `
    const [action,...args]=process.argv.slice(2)
    const e=process.env
    const expected=['--server='+e.CENTER,'--code='+e.EXPECTED,'--insecure']
    if (JSON.stringify(args)!==JSON.stringify(action==='enroll'?expected:[])) process.exit(1)
    require('node:fs').appendFileSync(e.CALLS,action+'\\n')
    if(e.PROBLEM===action) process.exit(2)
  `,
  )
  const adapter = join(home, 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist')
  await mkdir(adapter, { recursive: true })
  await writeFile(join(adapter, 'index.js'), problem === 'adapter' ? '' : 'export {}\n')
  await writeFile(join(dist, 'checkdir-child.js'), problem === 'checker' ? '' : 'export {}\n')
  const folder = {
    'cli-folder': join(dist, 'cli.js'),
    'checker-folder': join(dist, 'checkdir-child.js'),
    'adapter-folder': join(adapter, 'index.js'),
  }[problem]
  if (folder) {
    // Node 把目录当入口时会执行里面的 index.js。
    const program = await readFile(folder)
    await rm(folder)
    await mkdir(folder)
    await writeFile(join(folder, 'index.js'), program)
  }
  if (problem === 'link') await symlink('../outside', join(dist, 'link'))
  if (problem === 'empty') await writeFile(join(dist, 'cli.js'), '')
  if (problem === 'codex') await symlink('/usr/bin/uname', join(home, 'uname'))
  if (problem === 'missing') await rm(join(dist, 'cli.js'))
  await exec('tar', ['-czf', archive, '-C', home, 'dist', 'node_modules'])
  const data = await readFile(archive)
  let sum = createHash('sha256').update(data).digest('hex') + '\n'
  if (problem === 'checksum') sum = sum.split('').reverse().join('')
  if (problem === 'malformed') sum += '\n'
  if (problem !== 'codex')
    await writeFile(join(home, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  if (problem === 'node')
    await writeFile(join(home, 'node'), '#!/bin/sh\necho v20.0.0\n', { mode: 0o700 })
  else await symlink(process.execPath, join(home, 'node'))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('no test port')
  const center = (problem === 'case' ? 'HtTp' : 'http') + '://127.0.0.1:' + addr.port + '/sub/'
  const args = ['--server=' + center, '--code=' + code, '--insecure']
  return {
    args,
    requests,
    async run(argv = args) {
      const env = {
        HOME: home,
        PATH: problem === 'codex' ? home : home + ':/usr/bin:/bin',
        TMPDIR: temp,
        EXPECTED: code,
        CENTER: center,
        CALLS: calls,
        PROBLEM: problem,
      }
      const result = await exec('/bin/sh', [script, ...argv], {
        env,
        cwd: home,
        timeout: 8000,
      }).then(
        ({ stdout, stderr }) => ({ success: true, output: stdout + stderr }),
        (err: NodeJS.ErrnoException & { stderr: string; stdout: string }) => ({
          success: false,
          output: err.stdout + err.stderr,
        }),
      )
      expect(result.output.includes(code) || result.output.includes(home)).toBe(false)
      expect(await readdir(temp)).toEqual([])
      return { ...result, calls: await readFile(calls, 'utf8').catch(() => '') }
    },
  }
}

it.each(['plain', 'case'])(
  'keeps a subpath and a leading dash, then installs the service (%s)',
  async (problem) => {
    const t = await setup(problem)
    const result = await t.run()
    expect(result.success).toBe(true)
    expect(result.calls).toBe('enroll\ninstall-service\n')
    expect(result.output).toContain('PATH')
    expect(t.requests.sort()).toEqual(['/sub/edge/package.sha256', '/sub/edge/package.tgz'])
  },
)

it.each(['node', 'codex'])('checks %s before downloading', async (problem) => {
  const t = await setup(problem)
  const r = await t.run()
  expect(r.success).toBe(false)
  expect(r.output.toLowerCase()).toContain(problem)
  expect(t.requests).toEqual([])
})

it('rejects implicit HTTP, ambiguous arguments and malformed URLs without using the network', async () => {
  const t = await setup()
  const [server, code, flag] = t.args
  for (const args of [
    [server, code],
    [server, flag],
    [...t.args, code],
    [...t.args, server],
    [...t.args, flag],
    [...t.args, '--other'],
    [server + '?x', code, flag],
    [server + '#x', code, flag],
  ]) {
    const r = await t.run(args as string[])
    expect(r.success).toBe(false)
    expect(r.output).toMatch(/server|arguments|HTTPS/)
  }
  expect(t.requests).toEqual([])
})

it.each([
  'redirect',
  'offline',
  'checksum',
  'malformed',
  'link',
  'missing',
  'empty',
  'checker',
  'adapter',
  'cli-folder',
  'checker-folder',
  'adapter-folder',
])('does not execute an unverified download (%s)', async (problem) => {
  const t = await setup(problem)
  const r = await t.run()
  expect(t.requests.length).toBeGreaterThan(0)
  expect(t.requests).not.toContain('/elsewhere')
  expect(r.success).toBe(false)
  expect(r.output).toMatch(/download|package|checksum/i)
  expect(r.calls).toBe('')
})

it.each(['enroll', 'install-service'])(
  'stops if %s fails and does not retry the code',
  async (problem) => {
    const t = await setup(problem)
    const r = await t.run()
    expect(r.success).toBe(false)
    expect(r.calls).toBe(problem === 'enroll' ? 'enroll\n' : 'enroll\ninstall-service\n')
    if (problem === 'install-service') expect(r.output).toContain('install-service')
  },
)
