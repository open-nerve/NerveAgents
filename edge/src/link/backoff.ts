const FIRST_MS = 1000
const LONGEST_MS = 30_000

export interface Backoff {
  /** 这次等多少毫秒 */
  next(): number
  /** 从头算起 */
  reset(): void
}

/** 逐次加倍。实际等的在一半到全部之间随机，中心重启后各台机器才不会同时连上来 */
export function createBackoff(): Backoff {
  let limit = FIRST_MS
  return {
    next() {
      const ms = Math.round(limit * (0.5 + Math.random() / 2))
      limit = Math.min(limit * 2, LONGEST_MS)
      return ms
    },
    reset() {
      limit = FIRST_MS
    },
  }
}
