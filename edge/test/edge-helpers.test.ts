import { setImmediate } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { endPrograms, startedBy, type Program } from './edge-helpers.js'

const scan = vi.hoisted(() => ({ count: 0, active: 0, peak: 0 }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async readdir(path: string) {
      if (path !== '/proc') return fs.readdir(path)
      ++scan.count
      return Array.from({ length: 522 }, (_, i) => String(i + 1))
    },
    async readFile(path: string, encoding: 'utf8') {
      if (!path.startsWith('/proc/')) return fs.readFile(path, encoding)
      scan.peak = Math.max(++scan.active, scan.peak)
      await setImmediate()
      --scan.active
      if (path === '/proc/522/environ') return 'NERVEAGENTS_HOME=b\0'
      if (path === '/proc/521/environ') throw new Error('gone')
      return 'NERVEAGENTS_HOME=ab\0'
    },
  }
})

it('waits for descendants once per home with a bounded scan even after repeated restarts', async () => {
  const ended = Array.from(
    { length: 8 },
    () =>
      ({
        home: 'a',
        child: { kill: vi.fn() },
        exited: Promise.resolve([0, null]),
      }) as unknown as Program,
  )
  await endPrograms(ended)
  expect(scan.count).toBe(1)
  expect(scan.peak).toBeGreaterThan(1)
  expect(scan.peak).toBeLessThanOrEqual(16)
  expect(await startedBy('b')).toEqual(['522'])
  expect(scan.active).toBe(0)
})
