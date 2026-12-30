import { ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkDir } from '../src/checkdir.js'
import {
  commandWithDeadDirs,
  deafCommand,
  endProcess,
  isAlive,
  makeDeadDir,
  pidIn,
  stuckOn,
} from './dead-dir/helpers.js'

/** 真实路径。里面的 `home` 是主目录，也是默认的允许范围 */
let top: string
const at = (...names: string[]) => join(top, ...names)

beforeEach(async () => {
  top = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-checkdir-')))
  await mkdir(at('home/code/app'), { recursive: true })
  await mkdir(at('outside/secret'), { recursive: true })
  await writeFile(at('home/file'), '')
  await writeFile(at('outside/file'), '')
  vi.stubEnv('HOME', at('home'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  // 没有权限的目录删不掉
  await chmod(at('home/locked'), 0o700).catch(() => {})
  await rm(top, { recursive: true })
})

type Options = Parameters<typeof checkDir>[2]

/** 真实路径，或者错误代码。报错里不能有路径 */
async function check(path: string, roots = ['~'], options?: Options): Promise<string> {
  try {
    return (await checkDir(path, roots, options)).resolvedPath
  } catch (error) {
    const { code, message } = error as { code: string; message: string }
    expect(message).toMatch(/^[a-z ,]+$/)
    expect(message).not.toContain('home/')
    return code
  }
}

describe('a directory in the allowed range', () => {
  it.each([
    ['an absolute path', () => at('home/code'), 'home/code'],
    ['the home directory', () => '~', 'home'],
    ['the home directory with a slash', () => '~/', 'home'],
    ['below the home directory', () => '~/code/app', 'home/code/app'],
    ['two slashes after the ~', () => '~//code', 'home/code'],
    ['a relative path, seen from the home directory', () => 'code/app', 'home/code/app'],
    ['with ./ and ..', () => './code/../code/app/..', 'home/code'],
    ['slashes at the end', () => at('home/code//'), 'home/code'],
  ])('is accepted: %s', async (_, path, real) => {
    expect(await check(path())).toBe(at(real))
  })

  it.each(['with a space', ' 前后有空格 ', '项目/中文', '~', '..more', 'a\nb', '%2e%2e'])(
    'can have any name: %j',
    async (name) => {
      await mkdir(at('home', name), { recursive: true })
      expect(await check(at('home', name))).toBe(at('home', name))
      expect(await check(`~/${name}`)).toBe(at('home', name))
    },
  )

  it('is named by where it really is', async () => {
    await symlink(at('home/code'), at('home/link'))
    await symlink('link/app', at('home/second'))
    expect(await check('~/link/app')).toBe(at('home/code/app'))
    expect(await check('second')).toBe(at('home/code/app'))
  })

  it('may be reached through a link from outside', async () => {
    await symlink(at('home/code'), at('outside/link'))
    expect(await check(at('outside/link'))).toBe(at('home/code'))
  })

  it('takes .. from the directory reached through a link', async () => {
    await symlink('code/app', at('home/link'))
    for (const link of ['link', '~/link', at('home/link')]) {
      expect(await check(`${link}/..//`)).toBe(at('home/code'))
      expect(await check(`${link}/../app`)).toBe(at('home/code/app'))
    }
    await symlink(at('home/code/app'), at('outside/in'))
    expect(await check('../outside/in/../app')).toBe(at('home/code/app'))
    // 从主目录的上一级走回来，或经过允许的另一个根
    expect(await check('../home/code')).toBe(at('home/code'))
    expect(await check('../outside/../home/code', ['~', '../outside'])).toBe(at('home/code'))
  })
})

describe('the allowed range', () => {
  it('does not reach to a directory whose name only begins the same', async () => {
    await mkdir(at('home/ab'))
    await mkdir(at('home/a'))
    expect(await check(at('home/ab'), [at('home/a')])).toBe('dir_not_allowed')
    expect(await check(at('home/a'), [at('home/ab')])).toBe('dir_not_allowed')
    expect(await check(at('home/a'), [at('home/a')])).toBe(at('home/a'))
  })

  it('can be a link itself', async () => {
    await symlink(at('outside'), at('range'))
    expect(await check(at('outside/secret'), [at('range')])).toBe(at('outside/secret'))
    expect(await check(at('range/secret'), [at('range')])).toBe(at('outside/secret'))
    expect(await check(at('range'), [at('range')])).toBe(at('outside'))
    expect(await check('~', [at('range')])).toBe('dir_not_allowed')
  })

  it('takes .. in a root from the target of a link as well', async () => {
    await symlink('code/app', at('home/link'))
    for (const root of ['link/..', '~/link/..', `${at('home/link')}/..//`]) {
      expect(await check('~', [root])).toBe('dir_not_allowed')
      expect(await check('code', [root])).toBe(at('home/code'))
    }
    await symlink(at('outside/secret'), at('home/other'))
    expect(await check('../outside', ['other/..'])).toBe(at('outside'))
    expect(await check('~/../outside/secret', ['../outside'])).toBe(at('outside/secret'))
    expect(await check(`${at('home')}/../home/code`, ['~/code'])).toBe(at('home/code'))
  })

  it('does not widen the range by skipping an unusable part of a root', async () => {
    await symlink('missing', at('home/broken'))
    for (const root of ['missing/..', '~/broken/..', 'file/..', `${at('missing')}/..`]) {
      expect(await check('code', [root])).toBe('dir_not_allowed')
    }
  })

  it('can be everything', async () => {
    expect(await check(at('outside/secret'), ['/'])).toBe(at('outside/secret'))
    expect(await check('/', ['/'])).toBe('/')
    expect(await check(at('outside/nothing'), ['/'])).toBe('dir_not_found')
  })

  it('is written like the paths that are checked', async () => {
    expect(await check('~/code', ['~/code/'])).toBe(at('home/code'))
    expect(await check('~/code/app', ['code'])).toBe(at('home/code/app'))
    expect(await check('~', ['~/code'])).toBe('dir_not_allowed')
  })

  it('has several parts, those that do not exist count for nothing', async () => {
    const roots = [at('nothing'), at('home/file/x'), at('outside'), '~/code']
    expect(await check(at('outside/secret'), roots)).toBe(at('outside/secret'))
    expect(await check('~/code/app', roots)).toBe(at('home/code/app'))
    expect(await check('~', roots)).toBe('dir_not_allowed')
    expect(await check(at('nothing/x'), roots)).toBe('dir_not_allowed')
    expect(await check('~', [])).toBe('dir_not_allowed')
  })
})

describe('a directory that cannot be used', () => {
  it('is said to be missing, or no directory', async () => {
    expect(await check('~/nothing')).toBe('dir_not_found')
    expect(await check('~/nothing/at/all')).toBe('dir_not_found')
    expect(await check('~user/code')).toBe('dir_not_found')
    expect(await check('~/file')).toBe('dir_not_a_directory')
    expect(await check('~/file/')).toBe('dir_not_a_directory')
    // 文件下面不会有东西
    expect(await check('~/file/x')).toBe('dir_not_found')
    await symlink('file', at('home/link'))
    expect(await check('~/link')).toBe('dir_not_a_directory')
  })

  it('is only said to be not allowed when it is outside, whatever is there', async () => {
    for (const name of ['secret', 'nothing', 'nothing/x', 'file', 'file/x']) {
      expect(await check(at('outside', name))).toBe('dir_not_allowed')
      const there = relative(at('home'), at('outside', name))
      expect(await check(there)).toBe('dir_not_allowed')
      expect(await check(`~/${there}`)).toBe('dir_not_allowed')
    }
  })

  it('is outside when a link leads there, also when nothing is there', async () => {
    await symlink(at('outside'), at('home/out'))
    for (const name of ['', 'secret', 'nothing', 'file', 'file/x']) {
      expect(await check(join('~/out', name))).toBe('dir_not_allowed')
    }
    await symlink(at('outside/nothing'), at('home/broken'))
    await symlink('../outside/nothing', at('home/relative'))
    await symlink('broken/x', at('home/second'))
    // `..` 从链接指到的地方算起
    await symlink('out/../outside/nothing', at('home/dots'))
    for (const name of ['broken', 'broken/x', 'relative', 'second', 'dots']) {
      expect(await check(`~/${name}`)).toBe('dir_not_allowed')
    }
  })

  it('is missing when a link leads nowhere within the range', async () => {
    await symlink('code/nothing', at('home/broken'))
    await symlink(at('home/broken/x'), at('outside/broken'))
    expect(await check('~/broken')).toBe('dir_not_found')
    expect(await check('~/broken/x')).toBe('dir_not_found')
    expect(await check(at('outside/broken'))).toBe('dir_not_found')
  })

  it('does not step over a missing entry or a file with ..', async () => {
    await symlink('code/nothing', at('home/broken'))
    for (const path of ['missing/../code', '~/broken/..', 'file/../code', 'file/.']) {
      expect(await check(path)).toBe('dir_not_found')
    }
  })

  it('does not reveal whether a path outside exists by stepping back into the range', async () => {
    await symlink(at('outside/secret'), at('home/out'))
    await symlink(at('outside/nothing'), at('home/broken'))
    for (const link of ['out', 'broken']) {
      expect(await check(`~/${link}/..`)).toBe('dir_not_allowed')
      expect(await check(`~/${link}/../../home`)).toBe('dir_not_allowed')
    }
    for (const name of ['secret', 'nothing', 'file']) {
      expect(await check(`../outside/${name}/../../home`)).toBe('dir_not_allowed')
    }
  })

  it('cannot be entered when nobody knows where it is', async () => {
    await symlink('loop', at('home/loop'))
    expect(await check('~/loop')).toBe('dir_not_allowed')
    expect(await check('~/a\0b')).toBe('dir_not_allowed')
    expect(await check(`~/${'x/'.repeat(1000)}`)).toBe('dir_not_found')
    expect(await check(`~/${'x/'.repeat(100_000)}`)).toBe('dir_not_allowed')
  })

  // 权限拦不住 root，以 root 运行时这一条不跑
  it.skipIf(process.getuid?.() === 0)(
    'is not allowed when this user cannot enter it (not checked as root)',
    async () => {
      const locked = at('home/locked')
      await mkdir(join(locked, 'inner'), { recursive: true })
      for (const mode of [0o000, 0o600]) {
        await chmod(locked, mode)
        expect(await check(locked)).toBe('dir_not_allowed')
        expect(await check(join(locked, 'inner'))).toBe('dir_not_allowed')
        expect(await check(join(locked, 'nothing'))).toBe('dir_not_allowed')
      }
      // 进得去、列不出来的可以用
      await chmod(locked, 0o100)
      expect(await check(locked)).toBe(locked)
      expect(await check(join(locked, 'inner'))).toBe(join(locked, 'inner'))
    },
  )
})

describe('a directory that does not respond', { timeout: 20_000 }, () => {
  const command = commandWithDeadDirs()
  /** 够它起来、卡住 */
  const soon = { command, limitMs: 2000 }

  it('is given up after a while, and so is the process that looks at it', async () => {
    const dead = await makeDeadDir(at('home'))
    const checks = [dead, '~/dead/below'].map((path) => check(path, ['~'], soon))
    expect(await Promise.all(checks)).toEqual(['dir_not_responding', 'dir_not_responding'])
    const stuck = await stuckOn(dead)
    expect(stuck).toHaveLength(2)
    await vi.waitFor(() => expect(stuck.filter(isAlive)).toEqual([]))
  })

  it('keeps nothing from being used that is in another part of the range', async () => {
    const dead = await makeDeadDir(at('outside'))
    // 比 Node 平时的线程多
    const roots = [...Array.from({ length: 6 }, (_, i) => join(dead, String(i))), '~']
    expect(await check('~/code', roots, { command })).toBe(at('home/code'))
    expect(await check('~/nothing', roots, { command })).toBe('dir_not_found')
    expect(await check('~/file', roots, { command })).toBe('dir_not_a_directory')
    // 说不准在不在它里面
    expect(await check(at('outside'), roots, soon)).toBe('dir_not_responding')
  })

  it('is not needed to say no when all parts of the range have answered', async () => {
    await makeDeadDir(at('home'))
    expect(await check(at('outside'), ['~', '~/nothing'], { command })).toBe('dir_not_allowed')
  })
})

describe('the process that looks at the directory', { timeout: 20_000 }, () => {
  const script = (text: string) => [process.execPath, '-e', text]

  it('limits stuck checks, counts queueing in the deadline and frees places on exit', async () => {
    const ready = at('ready')
    await mkdir(ready)
    const command = script(`
      const fs = require('node:fs')
      const ready = ${JSON.stringify(ready)}
      fs.writeFileSync(ready + '/' + process.pid, '')
      const timer = setInterval(() => {
        if (!fs.existsSync(ready + '/go')) return
        clearInterval(timer)
        console.log(JSON.stringify({ resolvedPath: '/' }))
      }, 10)`)
    const busy = Array.from({ length: 8 }, () => check('~', ['~'], { command }))
    const next = script('console.log(JSON.stringify({ resolvedPath: "/next" }))')
    try {
      await vi.waitFor(async () => expect(await readdir(ready)).toHaveLength(8), { timeout: 5000 })
      expect(await check('~', ['~'], { command: next, limitMs: 500 })).toBe('dir_not_responding')
    } finally {
      await writeFile(join(ready, 'go'), '')
      expect(await Promise.all(busy)).toEqual(Array<string>(8).fill('/'))
    }
    expect(await check('~', ['~'], { command: next })).toBe('/next')
  })

  it('gets nothing that others could read, or that is none of its business', async () => {
    vi.stubEnv('NERVEAGENTS_TOKEN', 'token')
    const tell = `const { argv, env, execArgv } = process
      const about = JSON.stringify({ argv, env, execArgv, cwd: process.cwd() })
      console.log(JSON.stringify({ resolvedPath: '/' + about }))`
    const about = await check(at('home'), [at('home')], { command: script(tell) })
    expect(about).toContain('"cwd":"/"')
    expect(about).not.toContain(top)
    expect(about).not.toContain('token')
  })

  it.each([
    ['nothing', ''],
    ['no JSON', 'console.log("x")'],
    ['nothing that is known', 'console.log("{}")'],
    ['null', 'console.log("null")'],
    ['another code', 'console.log(`{"code":"internal"}`)'],
    ['a code that every object has', 'console.log(`{"code":"toString"}`)'],
    ['a relative path', 'console.log(`{"resolvedPath":"code"}`)'],
    ['no path', 'console.log(`{"resolvedPath":["/"]}`)'],
    ['half a line', 'process.stdout.write(`{"resolvedPath":`)'],
    ['half a line, then it is killed', 'process.stdout.write("{"); process.kill(process.pid)'],
  ])('is not believed when it says %s', async (_, text) => {
    expect(await check('~', ['~'], { command: script(text) })).toBe('internal')
  })

  it.each([['/nothing/here'], [''], [tmpdir()]])('cannot be started: %j', async (file) => {
    expect(await check('~', ['~'], { command: [file] })).toBe('internal')
  })

  it('is killed after the limit, it need not listen', async () => {
    const options = { command: deafCommand(at('pid')), limitMs: 2000 }
    expect(await check('~', ['~'], options)).toBe('dir_not_responding')
    const pid = await pidIn(at('pid'))
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false))
  })

  it('holds up nothing when it cannot even be killed', async () => {
    const kill = vi.spyOn(ChildProcess.prototype, 'kill').mockReturnValue(true)
    const options = { command: deafCommand(at('pid')), limitMs: 500 }
    expect(await check('~', ['~'], options)).toBe('dir_not_responding')
    kill.mockRestore()
    const pid = await pidIn(at('pid'))
    expect(isAlive(pid)).toBe(true)
    await endProcess(pid, top)
  })
})

it('详情读取取消时释放挂起的目录检查，已取消的读取不再启动子进程', async () => {
  const stop = new AbortController()
  const file = at('detail-pid')
  const options = { signal: stop.signal, command: deafCommand(file), limitMs: 5000 }
  const read = check('~', ['~'], options)
  const pid = await pidIn(file)
  stop.abort()
  await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 1500 })
  expect(await read).toBe('dir_not_responding')
  const second = at('detail-not-started')
  expect(await check('~', ['~'], { ...options, command: deafCommand(second) })).toBe(
    'dir_not_responding',
  )
  expect(await readdir(top)).not.toContain('detail-not-started')
}, 15000)
