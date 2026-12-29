import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkDir } from '../src/checkdir.js'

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

/** 真实路径，或者错误代码。报错里不能有路径 */
async function check(path: string, roots = ['~']): Promise<string> {
  try {
    return (await checkDir(path, roots)).resolvedPath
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
