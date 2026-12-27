import { performance } from 'node:perf_hooks'
import { clearTimeout, setTimeout } from 'node:timers'

/** 时间和定时器都从这里拿，测试才能自己控制 */
export interface Clock {
  /** 墙上时间，毫秒 */
  now(): number
  /** 只会往前走的毫秒数，用来算时长 */
  monotonic(): number
  /** 过 `ms` 毫秒执行一次，返回取消的办法 */
  after(ms: number, run: () => void): () => void
}

export const systemClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}
