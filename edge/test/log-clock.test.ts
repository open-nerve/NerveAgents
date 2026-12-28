import { afterEach, expect, it, vi } from 'vitest'
import { systemClock } from '../src/clock.js'
import { createLogger } from '../src/log.js'

afterEach(() => vi.restoreAllMocks())

it('logs one JSON line per entry to stderr', () => {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const log = createLogger()
  log.info('opened', { sessionId: 's1', count: 2 })
  log.warn('line\nbreak')
  const lines = write.mock.calls.map(([line]) => String(line))
  expect(lines.every((line) => line.indexOf('\n') === line.length - 1)).toBe(true)
  const time = expect.stringMatching(/^\d{4}-.*Z$/) as string
  expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
    { time, level: 'info', message: 'opened', sessionId: 's1', count: 2 },
    { time, level: 'warn', message: 'line\nbreak' },
  ])
})

it('runs a timer once unless it is cancelled', async () => {
  const cancelled = vi.fn()
  systemClock.after(1, cancelled)()
  const before = systemClock.monotonic()
  await new Promise<void>((resolve) => systemClock.after(5, resolve))
  expect(systemClock.monotonic()).toBeGreaterThan(before)
  expect(cancelled).not.toHaveBeenCalled()
  expect(Math.abs(systemClock.now() - Date.now())).toBeLessThan(1000)
})
