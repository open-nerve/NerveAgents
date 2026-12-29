import * as sync from 'node:fs'
import * as promises from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { checkDir } from '../../src/checkdir.js'

vi.mock('node:fs', { spy: true })
vi.mock('node:fs/promises', { spy: true })

/** 用过的文件函数，和给它的路径 */
const used = () =>
  [sync, promises].flatMap((module) =>
    Object.values(module).flatMap((one) =>
      vi.isMockFunction(one) ? one.mock.calls.map((args: unknown[]) => args[0]) : [],
    ),
  )

it('a check touches neither the directory nor the allowed range in this process', async () => {
  // 真的记得下来
  await promises.stat('/')
  expect(used()).toContain('/')
  vi.clearAllMocks()
  await checkDir(tmpdir(), ['/', homedir()])
  expect(used()).toEqual([])
})
