import { randomInt } from 'node:crypto'
import { test } from 'vitest'
import { systemClock } from '../../edge/src/clock.js'
import { checkAll } from '../helpers/check.js'
import { draw, play } from '../helpers/random.js'
import { explain } from '../helpers/report.js'
import { startStack } from '../helpers/stack.js'

const rounds = Number(process.env['NA_SYNC_ROUNDS'])
const first = Number(process.env['NA_SYNC_SEED'] || randomInt(2 ** 32))
if (!Number.isSafeInteger(rounds) || rounds < 1)
  throw new Error('ROUNDS must be a positive integer')
if (first !== first >>> 0) throw new Error('SEED must be an unsigned 32-bit integer')

for (let i = 0; i < rounds; i++) {
  const seed = (first + i) >>> 0
  const name = `random ${seed}`
  test(name, async ({ onTestFinished }) => {
    const deadline = systemClock.monotonic() + 170_000
    const plan = draw(seed)
    const steps = [`make test-sync-random ROUNDS=1 SEED=${seed}`]
    const stack = await startStack({ scenario: plan.scenario }, name)
    onTestFinished(() => stack.stop())
    const run = async () => {
      await play(plan, stack, steps)
      steps.push('check all')
      await checkAll(stack)
    }
    let clear!: () => void
    const timeout = new Promise<never>((_, reject) => {
      clear = systemClock.after(Math.max(0, deadline - systemClock.monotonic()), () =>
        reject(new Error('the test does not end')),
      )
    })
    try {
      await Promise.race([run(), stack.broken, timeout])
    } catch (error) {
      throw await explain(error, name, stack, steps)
    } finally {
      clear()
    }
  })
}
